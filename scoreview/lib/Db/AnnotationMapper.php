<?php

declare(strict_types=1);

namespace OCA\ScoreView\Db;

use OCP\AppFramework\Db\DoesNotExistException;
use OCP\AppFramework\Db\QBMapper;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

/**
 * @extends QBMapper<Annotation>
 */
class AnnotationMapper extends QBMapper {
	use FileRows;
	use UserRows;

	public function __construct(IDBConnection $db) {
		parent::__construct($db, 'scoreview_annotations', Annotation::class);
	}

	/**
	 * Alles, was eine Nutzerin zu dieser Datei sehen darf: die eigenen
	 * privaten Notizen PLUS alle geteilten Notizen dieser Datei
	 * (unabhängig davon, wer sie angelegt hat - "geteilt" heißt für jeden
	 * mit Dateizugriff sichtbar) PLUS alle Stimmnotizen. Letztere bewusst
	 * ungefiltert: Welche Stimme jemand singt, ist eine Anzeigewahl im
	 * Viewer, keine Berechtigung - der Client filtert.
	 *
	 * @return Annotation[]
	 */
	public function findVisibleForUser(int $fileId, string $userId): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->orX(
				$qb->expr()->eq('user_id', $qb->createNamedParameter($userId)),
				$qb->expr()->in('visibility', $qb->createNamedParameter(
					[Annotation::VISIBILITY_SHARED, Annotation::VISIBILITY_PARTS],
					IQueryBuilder::PARAM_STR_ARRAY,
				)),
			))
			->orderBy('measure_number', 'ASC')
			->addOrderBy('fraction', 'ASC');
		return $this->findEntities($qb);
	}

	/**
	 * Wie viele Notizen eine Nutzerin zu einer Datei angelegt hat - gleich
	 * welcher Sichtbarkeit. Traegt der Index `sv_annot_file_user`.
	 */
	public function countByFileAndUser(int $fileId, string $userId): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('*', 'n'))
			->from($this->getTableName())
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('user_id', $qb->createNamedParameter($userId)));
		$result = $qb->executeQuery();
		$count = (int)$result->fetchOne();
		$result->closeCursor();
		return $count;
	}

	/**
	 * Nur ueber Datei-ID gefiltert, bewusst OHNE Owner-Einschraenkung (anders
	 * als der Name suggerieren mag) - geteilte Notizen duerfen
	 * von JEDER Nutzerin mit Schreibrecht auf die Datei geaendert werden,
	 * nicht nur von der Autorin. Die eigentliche
	 * Zugriffsentscheidung (Owner bei privat, Schreibrecht bei geteilt) treffen
	 * AnnotationService::updateContent()/delete() anhand des von
	 * AnnotationController::canWriteShared() durchgereichten Rechts, nicht
	 * diese Abfrage - sie liefert nur "existiert diese ID zu dieser Datei
	 * ueberhaupt".
	 */
	public function findByIdAndFileId(int $id, int $fileId): ?Annotation {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')
			->from($this->getTableName())
			->where($qb->expr()->eq('id', $qb->createNamedParameter($id, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)));
		try {
			return $this->findEntity($qb);
		} catch (DoesNotExistException) {
			return null;
		}
	}
}
