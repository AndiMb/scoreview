<?php

declare(strict_types=1);

namespace OCA\ScoreView\Db;

use OCP\AppFramework\Db\DoesNotExistException;
use OCP\AppFramework\Db\QBMapper;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

/**
 * @extends QBMapper<ScoreConversion>
 */
class ScoreConversionMapper extends QBMapper {
	use FileRows;

	public function __construct(IDBConnection $db) {
		parent::__construct($db, 'scoreview_conversions', ScoreConversion::class);
	}

	public function findByFileIdAndEtag(int $fileId, string $etag): ?ScoreConversion {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('etag', $qb->createNamedParameter($etag)));
		try {
			return $this->findEntity($qb);
		} catch (DoesNotExistException) {
			return null;
		}
	}

	/**
	 * Moves the time of a run's next step, if the row still is what the
	 * caller read - the lock of the sidecar path. One UPDATE with the old
	 * value in its WHERE: of several processes that read the same row, the
	 * database lets exactly one through, on every database and without a
	 * memory cache. The status is part of the comparison so that a row
	 * finished and restarted within one second is not mistaken for the old.
	 *
	 * @return bool whether this caller moved it
	 */
	public function moveNextStep(ScoreConversion $conversion, int $to): bool {
		$qb = $this->db->getQueryBuilder();
		$qb->update($this->getTableName())
			->set('next_step_at', $qb->createNamedParameter($to, IQueryBuilder::PARAM_INT))
			->where($qb->expr()->eq('id', $qb->createNamedParameter($conversion->getId(), IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('next_step_at', $qb->createNamedParameter($conversion->getNextStepAt(), IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('status', $qb->createNamedParameter($conversion->getStatus())));
		return $qb->executeStatement() === 1;
	}

	/**
	 * The rows of many files at once, whatever their etag - one query per
	 * 1000 fileIds (Oracle's IN limit) instead of one per file.
	 *
	 * @param int[] $fileIds
	 * @return ScoreConversion[]
	 */
	public function findByFileIds(array $fileIds): array {
		$found = [];
		foreach (array_chunk(array_values(array_unique($fileIds)), 1000) as $chunk) {
			$qb = $this->db->getQueryBuilder();
			$qb->select('*')
				->from($this->getTableName())
				->where($qb->expr()->in('file_id', $qb->createNamedParameter($chunk, IQueryBuilder::PARAM_INT_ARRAY)));
			array_push($found, ...$this->findEntities($qb));
		}
		return $found;
	}

	/**
	 * Fuer die Cache-GC alter etag-Versionen einer Datei (siehe
	 * ConversionService::gcOldVersions) - Verzeichnisauflistung ueber
	 * ISimpleFolder liefert keine Unterordner, daher hier ueber die DB.
	 *
	 * @return ScoreConversion[]
	 */
	public function findAllByFileId(int $fileId): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)));
		return $this->findEntities($qb);
	}

	/**
	 * Ready conversions whose title, subtitle, composer or lyricist contain
	 * the term (E17). Newest first, so that a page of hits shows what was
	 * worked on last. One ready row per file: markReady() removes the older
	 * versions of a file (gcOldVersions).
	 *
	 * Access is NOT checked here - the table knows files, not people. The
	 * search provider resolves every hit in the searcher's own file tree and
	 * drops what is not there.
	 *
	 * @return ScoreConversion[]
	 */
	public function search(string $term, int $limit, int $offset): array {
		$qb = $this->db->getQueryBuilder();
		// `%` and `_` in the term are literal characters, not wildcards.
		$pattern = '%' . $this->db->escapeLikeParameter(mb_strtolower($term, 'UTF-8')) . '%';
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('status', $qb->createNamedParameter(ScoreConversion::STATUS_READY)))
			->andWhere($qb->expr()->like('search_text', $qb->createNamedParameter($pattern)))
			->orderBy('updated_at', 'DESC')
			->addOrderBy('id', 'DESC')
			->setMaxResults($limit)
			->setFirstResult($offset);
		return $this->findEntities($qb);
	}

	/**
	 * Ready conversions from before the count columns, in id order - for the
	 * repair step BackfillScoreCounts, which walks them in batches.
	 *
	 * @return ScoreConversion[]
	 */
	public function findReadyWithoutPageCount(int $afterId, int $limit): array {
		return $this->findReadyWithNull('page_count', $afterId, $limit);
	}

	/**
	 * Ready conversions from before the search columns, in id order - for
	 * the repair step BackfillSearchText, which walks them in batches.
	 *
	 * @return ScoreConversion[]
	 */
	public function findReadyWithoutSearchText(int $afterId, int $limit): array {
		return $this->findReadyWithNull('search_text', $afterId, $limit);
	}

	/**
	 * @return ScoreConversion[]
	 */
	private function findReadyWithNull(string $column, int $afterId, int $limit): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('status', $qb->createNamedParameter(ScoreConversion::STATUS_READY)))
			->andWhere($qb->expr()->isNull($column))
			->andWhere($qb->expr()->gt('id', $qb->createNamedParameter($afterId, IQueryBuilder::PARAM_INT)))
			->orderBy('id', 'ASC')
			->setMaxResults($limit);
		return $this->findEntities($qb);
	}
}
