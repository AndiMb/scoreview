<?php

declare(strict_types=1);

namespace OCA\ScoreView\BackgroundJob;

use OCA\ScoreView\Db\ScoreConversion;
use OCA\ScoreView\Service\ConversionService;
use OCA\ScoreView\Service\SidecarResult;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJobList;
use OCP\BackgroundJob\QueuedJob;

/**
 * Pollt GENAU EINMAL den Sidecar-Job-Status und reiht sich bei Bedarf selbst
 * per IJobList::scheduleAfter() neu ein, statt innerhalb eines einzigen
 * Laufs bis zu 300s mit sleep() zu blockieren - das wuerde die gesamte
 * Job-Queue der Instanz blockieren. ConvertScoreJob reicht den Sidecar-Job
 * ein und legt diesen Job mit Deadline an; ein Zyklus pro Aufruf.
 *
 * Cron's half of it: while a viewer is open, its status requests take the
 * same steps (Service\SidecarResult) and are usually quicker. This job then
 * finds the run ended and is gone; it is what finishes a run whose viewer
 * was closed.
 */
class PollConversionJob extends QueuedJob {
	private const POLL_INTERVAL_SECONDS = 3;

	public function __construct(
		ITimeFactory $time,
		private ConversionService $conversionService,
		private SidecarResult $sidecarResult,
		private IJobList $jobList,
	) {
		parent::__construct($time);
	}

	/**
	 * The argument for a submitted run - also to find its entry in the list again.
	 *
	 * @return array{fileId: int, etag: string, jobId: string, deadline: int}
	 */
	public static function argumentFor(ScoreConversion $conversion): array {
		return [
			'fileId' => $conversion->getFileId(),
			'etag' => $conversion->getEtag(),
			'jobId' => (string)$conversion->getSidecarJob(),
			'deadline' => $conversion->getSidecarDeadline(),
		];
	}

	/**
	 * @param array{fileId: int, etag: string, jobId: string, deadline: int} $argument
	 */
	protected function run($argument): void {
		$conversion = $this->conversionService->find((int)$argument['fileId'], (string)$argument['etag']);
		if ($conversion === null || $conversion->getStatus() !== ScoreConversion::STATUS_PROCESSING) {
			// Datei wurde in der Zwischenzeit erneut geschrieben (neuer
			// etag), oder der Lauf ist zu Ende - etwa weil ein offener
			// Viewer das Ergebnis schon geholt hat.
			return;
		}
		if ($conversion->getSidecarJob() === null && $conversion->getNextStepAt() === 0) {
			// Submitted before the row knew its job (an update of the app
			// while a conversion was running).
			$conversion->setSidecarJob((string)$argument['jobId']);
			$conversion->setSidecarDeadline((int)$argument['deadline']);
		}
		if ($conversion->getSidecarJob() !== (string)$argument['jobId']) {
			// The score was submitted again since; that run has its own job.
			return;
		}

		if (!$this->sidecarResult->step($conversion)) {
			$this->jobList->scheduleAfter(self::class, $this->time->getTime() + self::POLL_INTERVAL_SECONDS, $argument);
		}
	}
}
