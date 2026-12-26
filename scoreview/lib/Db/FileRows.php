<?php

declare(strict_types=1);

namespace OCA\ScoreView\Db;

use OCP\DB\QueryBuilder\IQueryBuilder;

/**
 * What every table keyed by a score's fileId needs for BackgroundJob\CleanupOrphansJob:
 * which files it has rows for, and removing one file's rows.
 *
 * Rows go only once the fileId exists nowhere any more, the trash included -
 * on purpose NOT on NodeDeletedEvent: that event already fires when a file
 * moves to the trash (checked on the test instance - the file keeps its
 * fileId there and can be restored). Deleting annotations, leaders or
 * recordings then would be an irreversible loss for a reversible action.
 *
 * The using class has the connection in `$db`, as QBMapper does.
 */
trait FileRows {
	abstract public function getTableName(): string;

	/**
	 * @return int[]
	 */
	public function findAllFileIds(): array {
		$qb = $this->db->getQueryBuilder();
		$qb->selectDistinct('file_id')->from($this->getTableName());
		$result = $qb->executeQuery();
		$ids = array_map(static fn (array $row) => (int)$row['file_id'], $result->fetchAll());
		$result->closeCursor();
		return $ids;
	}

	/**
	 * @return int number of deleted rows
	 */
	public function deleteByFileId(int $fileId): int {
		$qb = $this->db->getQueryBuilder();
		$qb->delete($this->getTableName())
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)));
		return $qb->executeStatement();
	}
}
