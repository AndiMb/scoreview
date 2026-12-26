<?php

declare(strict_types=1);

namespace OCA\ScoreView\Migration;

use OCA\ScoreView\Db\ScoreConversion;

/**
 * Fills page and measure count for scores converted before those columns
 * existed (Version000102Date20261101120000).
 *
 * A row this step cannot fill is read by ConversionService on the score's
 * next status poll, as any row it has not reached.
 */
class BackfillScoreCounts extends BackfillFromMeta {
	protected const WHAT = 'page count';

	public function getName(): string {
		return 'Fill page and measure count of converted scores';
	}

	protected function rows(int $afterId, int $limit): array {
		return $this->mapper->findReadyWithoutPageCount($afterId, $limit);
	}

	protected function fill(ScoreConversion $row, string $meta): bool {
		return $this->conversions->applyCounts($row, $meta);
	}
}
