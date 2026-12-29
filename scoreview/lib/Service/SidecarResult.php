<?php

declare(strict_types=1);

namespace OCA\ScoreView\Service;

use OCA\ScoreView\Db\ScoreConversion;
use OCP\AppFramework\Utility\ITimeFactory;
use Psr\Log\LoggerInterface;

/**
 * One step towards the result of a score the sidecar already has: ask for the
 * status once and, when it is ready, store the artifacts.
 *
 * Two callers take these steps and may do so at the same moment -
 * BackgroundJob\PollConversionJob in cron and the status request of every
 * open viewer (BackgroundJob\ConvertScoreJob::advance()). The claim on the
 * row (ConversionService::claim()) lets one of them through at a time, so the
 * result is stored once; it does not matter who gets there first, and a
 * viewer that is closed leaves nothing cron could not finish.
 *
 * No step waits for the conversion. The longest thing in one is a single
 * request to the sidecar (SidecarClient::DEFAULT_TIMEOUT_SECONDS), plus the
 * seconds a caller allows for downloads.
 */
class SidecarResult {
	/**
	 * A score that is not ready yet is not asked about again before this:
	 * with a whole choir waiting for the same score, every poll would
	 * otherwise become a request to the sidecar.
	 */
	private const POLL_PAUSE_SECONDS = 1;

	public function __construct(
		private ITimeFactory $time,
		private ConversionService $conversionService,
		private SidecarClient $sidecarClient,
		private LoggerInterface $logger,
	) {
	}

	/**
	 * @param ?int $downloadSeconds after how long to leave the remaining
	 *                              artifacts to the next step; null: fetch all. At least one is fetched, so
	 *                              every step gets further.
	 * @return bool whether the run has ended, well or badly; false also when
	 *              another process holds the step or none is due yet
	 */
	public function step(ScoreConversion $conversion, ?int $downloadSeconds = null): bool {
		$jobId = $conversion->getSidecarJob();
		if ($jobId === null || !$this->conversionService->claim($conversion)) {
			return false;
		}

		try {
			$result = $this->sidecarClient->pollStatus($jobId);
		} catch (\Throwable $e) {
			$this->log('ScoreView: sidecar status request failed for fileId={fileId}: {message}', $conversion, $e);
			return $this->fail($conversion, $e->getMessage(), ConverterException::codeOf($e));
		}

		if ($result['status'] === 'ready') {
			try {
				return $this->store($conversion, $result, $downloadSeconds);
			} catch (\Throwable $e) {
				$this->log('ScoreView: conversion failed for fileId={fileId}: {message}', $conversion, $e);
				return $this->fail($conversion, $e->getMessage(), ConverterException::codeOf($e));
			}
		}
		if ($result['status'] === 'error') {
			return $this->fail(
				$conversion,
				(string)($result['error'] ?? 'Unknown sidecar error'),
				SidecarClient::jobErrorCode($result['errorCode'] ?? null),
			);
		}

		// Noch pending/processing.
		if ($this->time->getTime() >= $conversion->getSidecarDeadline()) {
			return $this->fail($conversion, 'Sidecar timeout: conversion did not finish in time.', ScoreConversion::ERROR_TIMEOUT);
		}
		$this->conversionService->releaseClaim($conversion, self::POLL_PAUSE_SECONDS);
		return false;
	}

	/**
	 * Fetches and stores one artifact after the other, from where the last
	 * step stopped. Written as they come rather than collected first: a long
	 * score behind a slow connection takes several steps, and between them
	 * there is nowhere else to keep the pages.
	 *
	 * @param array{status: string, error?: string, errorCode?: string, files?: array{pages: string[], midi: string, timingJson: string, measuresJson: string, metaJson: string}} $result
	 * @return bool whether everything is stored
	 */
	private function store(ScoreConversion $conversion, array $result, ?int $downloadSeconds): bool {
		$files = $result['files'] ?? throw new SidecarException('Sidecar reported ready without files.', 0, null, ScoreConversion::ERROR_SIDECAR_REJECTED);
		$pages = array_values($files['pages']);
		$artifacts = [];
		foreach ($pages as $i => $url) {
			$artifacts[] = ['page-' . ($i + 1), $url];
		}
		$artifacts[] = ['midi', $files['midi']];
		$artifacts[] = ['timing', $files['timingJson']];
		$artifacts[] = ['measures', $files['measuresJson']];
		// Last, so that the step that finishes the run has it in hand.
		$artifacts[] = ['meta', $files['metaJson']];

		$started = $this->time->getTime();
		$first = $conversion->getFetchedFiles();
		if ($first === 0) {
			$this->conversionService->beginArtifacts($conversion);
		}
		$content = '';
		for ($i = $first; $i < count($artifacts); $i++) {
			if ($downloadSeconds !== null && $i > $first && $this->time->getTime() - $started >= $downloadSeconds) {
				$conversion->setFetchedFiles($i);
				$this->conversionService->releaseClaim($conversion, 0);
				return false;
			}
			[$name, $url] = $artifacts[$i];
			$content = $this->sidecarClient->fetchFile($url);
			if (!$this->conversionService->keepClaim($conversion)) {
				return false;
			}
			$this->conversionService->writeArtifact($conversion, $name, $content);
		}

		// Diese Schritte gibt es nur auf dem Sidecar-Weg (siehe
		// ConvertScoreJob), die Herkunft steht hier also fest und wird nicht
		// nachgeschlagen.
		$this->conversionService->finishArtifacts($conversion, count($pages), $content, ConversionBackend::SIDECAR, null);
		return true;
	}

	private function fail(ScoreConversion $conversion, string $message, string $code): bool {
		// Whoever went on with the run meanwhile decides how it ends.
		if (!$this->conversionService->keepClaim($conversion)) {
			return false;
		}
		$this->conversionService->markError($conversion, $message, $code);
		return true;
	}

	private function log(string $logMessage, ScoreConversion $conversion, \Throwable $e): void {
		$this->logger->error($logMessage, [
			'fileId' => $conversion->getFileId(),
			'message' => $e->getMessage(),
			'exception' => $e,
		]);
	}
}
