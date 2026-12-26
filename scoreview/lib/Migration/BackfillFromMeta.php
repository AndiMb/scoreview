<?php

declare(strict_types=1);

namespace OCA\ScoreView\Migration;

use OCA\ScoreView\Db\ScoreConversion;
use OCA\ScoreView\Db\ScoreConversionMapper;
use OCA\ScoreView\Service\ConversionService;
use OCP\Migration\IOutput;
use OCP\Migration\IRepairStep;
use Psr\Log\LoggerInterface;

/**
 * Fills columns that came later from the meta.json a converted score already
 * has.
 *
 * Instead of raising CURRENT_FORMAT_VERSION: that would convert every score
 * of the instance again - minutes of MuseScore per score against one small
 * file read here.
 *
 * Repeatable and forgiving: a step only picks ready rows whose column is
 * still NULL, and a meta.json that cannot be read is logged and skipped.
 */
abstract class BackfillFromMeta implements IRepairStep {
	private const BATCH = 200;

	/** What is filled, for the messages: "page count". */
	protected const WHAT = '';

	public function __construct(
		protected ScoreConversionMapper $mapper,
		protected ConversionService $conversions,
		private LoggerInterface $logger,
	) {
	}

	/**
	 * @return ScoreConversion[] the next rows to fill, in id order
	 */
	abstract protected function rows(int $afterId, int $limit): array;

	/**
	 * Fills and stores one row.
	 *
	 * @return bool whether meta.json had anything to fill in
	 */
	abstract protected function fill(ScoreConversion $row, string $meta): bool;

	public function run(IOutput $output): void {
		$filled = 0;
		$failed = 0;
		$afterId = 0;
		do {
			$rows = $this->rows($afterId, self::BATCH);
			foreach ($rows as $row) {
				$afterId = max($afterId, (int)$row->getId());
				try {
					$meta = $this->conversions->getMetaJsonFile($row->getFileId(), $row->getEtag())->getContent();
					if ($this->fill($row, $meta)) {
						$filled++;
					}
				} catch (\Throwable $e) {
					$failed++;
					$this->logger->info('ScoreView: no ' . static::WHAT . ' for file {fileId}: {message}', [
						'fileId' => $row->getFileId(),
						'message' => $e->getMessage(),
						'app' => 'scoreview',
					]);
				}
			}
		} while (count($rows) === self::BATCH);

		$output->info(sprintf('ScoreView: %s filled for %d score(s), %d without readable metadata.', static::WHAT, $filled, $failed));
	}
}
