<?php

declare(strict_types=1);

namespace OCA\ScoreView\Db;

/**
 * Removing one person's rows, for UserDeletedEvent. Unlike a file in the
 * trash (FileRows) there is nothing to restore: the account is gone, and its
 * content has no place in the database any more.
 *
 * The using class has the connection in `$db`, as QBMapper does.
 */
trait UserRows {
	abstract public function getTableName(): string;

	/**
	 * @return int number of deleted rows
	 */
	public function deleteByUserId(string $userId): int {
		$qb = $this->db->getQueryBuilder();
		$qb->delete($this->getTableName())
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)));
		return $qb->executeStatement();
	}
}
