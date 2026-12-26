<?php

declare(strict_types=1);

namespace OCA\ScoreView\Migration;

use OCA\ScoreView\Db\ScoreConversion;

/**
 * Fills title, composer and the searched text (E17) for scores converted
 * before those columns existed.
 *
 * A score whose meta.json cannot be read is just not found by its title
 * until its next conversion.
 * A score without any title or composer stays NULL and is read again on the
 * next update, which costs one small read.
 */
class BackfillSearchText extends BackfillFromMeta {
	protected const WHAT = 'search text';

	public function getName(): string {
		return 'Fill title and composer of converted scores for the search';
	}

	protected function rows(int $afterId, int $limit): array {
		return $this->mapper->findReadyWithoutSearchText($afterId, $limit);
	}

	protected function fill(ScoreConversion $row, string $meta): bool {
		$this->conversions->applySearchFields($row, $meta);
		if ($row->getSearchText() === null) {
			return false;
		}
		$this->mapper->update($row);
		return true;
	}
}
