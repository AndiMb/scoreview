<?php

declare(strict_types=1);

namespace OCA\ScoreView\Db;

use OCP\AppFramework\Db\Entity;
use OCP\DB\Types;

/**
 * Konvertierungsstatus einer .mscz-Datei für einen bestimmten etag. Ein
 * Re-Upload/eine Bearbeitung ändert den etag und erzeugt damit implizit
 * einen neuen Datensatz statt den alten zu überschreiben - das Caching in
 * IAppData folgt exakt demselben Schlüssel (fileId, etag).
 *
 * @method int getFileId()
 * @method void setFileId(int $fileId)
 * @method string getEtag()
 * @method void setEtag(string $etag)
 * @method string getStatus()
 * @method void setStatus(string $status)
 * @method ?string getErrorMessage()
 * @method void setErrorMessage(?string $errorMessage)
 * @method ?string getErrorCode()
 * @method void setErrorCode(?string $errorCode)
 * @method ?string getBackend()
 * @method void setBackend(?string $backend)
 * @method ?string getEngineVersion()
 * @method void setEngineVersion(?string $engineVersion)
 * @method int getFormatVersion()
 * @method void setFormatVersion(int $formatVersion)
 * @method ?string getTitle()
 * @method void setTitle(?string $title)
 * @method ?string getComposer()
 * @method void setComposer(?string $composer)
 * @method ?string getSearchText()
 * @method void setSearchText(?string $searchText)
 * @method ?int getPageCount()
 * @method void setPageCount(?int $pageCount)
 * @method ?int getMeasureCount()
 * @method void setMeasureCount(?int $measureCount)
 * @method int getNextStepAt()
 * @method void setNextStepAt(int $nextStepAt)
 * @method ?string getSidecarJob()
 * @method void setSidecarJob(?string $sidecarJob)
 * @method int getSidecarDeadline()
 * @method void setSidecarDeadline(int $sidecarDeadline)
 * @method int getFetchedFiles()
 * @method void setFetchedFiles(int $fetchedFiles)
 * @method int getBusyRetries()
 * @method void setBusyRetries(int $busyRetries)
 * @method \DateTime getCreatedAt()
 * @method void setCreatedAt(\DateTime $createdAt)
 * @method \DateTime getUpdatedAt()
 * @method void setUpdatedAt(\DateTime $updatedAt)
 */
class ScoreConversion extends Entity {
	public const STATUS_PENDING = 'pending';
	public const STATUS_PROCESSING = 'processing';
	public const STATUS_READY = 'ready';
	public const STATUS_ERROR = 'error';

	/**
	 * Feste Wertemenge - erlaubt eine feste Uebersetzung je Code
	 * beim Anzeigen (siehe ScoreViewer.vue errorCodeText()) statt eines
	 * rohen, nur einmal in der Sprache des Konvertierenden geschriebenen
	 * Fehlertexts. `ERROR_UNKNOWN` ist zugleich expliziter Code und Fallback
	 * fuer einen fehlenden/nicht erkannten Code.
	 */
	public const ERROR_SIDECAR_UNREACHABLE = 'sidecar_unreachable';
	public const ERROR_SIDECAR_REJECTED = 'sidecar_rejected';
	/** Lokaler Weg gewaehlt, aber nicht lauffaehig - siehe Service\LocalConverter. */
	public const ERROR_LOCAL_UNAVAILABLE = 'local_unavailable';
	public const ERROR_CONVERSION_FAILED = 'conversion_failed';
	public const ERROR_TIMEOUT = 'timeout';
	public const ERROR_NO_PAGES = 'no_pages';
	public const ERROR_TOO_LARGE = 'too_large';
	/**
	 * Der Lauf, der diesen Datensatz hielt, hat ihn nie beendet -
	 * Prozessabbruch, OOM-Kill oder ein Cron, der nicht laeuft.
	 *
	 * Bewusst KEIN ERROR_TIMEOUT: das hiesse "diese Partitur war zu langsam"
	 * und steht damit fuer einen Inhaltsfehler. Hier ist die Partitur
	 * unverdaechtig - es fehlt der Lauf. Der Unterschied ist nicht kosmetisch:
	 * Service\ClientFallback entscheidet an den Codes, ob der Browser
	 * uebernehmen soll, und beide Antworten waeren hier falsch (siehe dort).
	 */
	public const ERROR_STALE = 'stale';
	/**
	 * Der Sidecar blieb ueber alle Neuversuche hinweg ausgelastet (volle
	 * Warteschlange, siehe BackgroundJob\ConvertScoreJob::MAX_BUSY_RETRIES).
	 * Weder ein Inhalts- noch ein Infrastrukturfehler - Service\ClientFallback
	 * wertet ihn deshalb nicht als Grund fuer den Browser, und der
	 * Statusendpunkt reiht beim naechsten Oeffnen einen neuen Versuch ein.
	 */
	public const ERROR_SIDECAR_BUSY = 'sidecar_busy';
	public const ERROR_UNKNOWN = 'unknown';

	protected $fileId;
	protected $etag;
	protected $status;
	protected $errorMessage;
	protected $errorCode;
	/**
	 * Welcher Konvertierungsweg diese Darstellung erzeugt hat
	 * (Service\ConversionBackend): `sidecar`, `local` - oder NULL fuer
	 * Datensaetze aus der Zeit vor der Spalte. Rein beschreibend: der Viewer
	 * zeigt es an, verzweigt aber nirgends danach (siehe
	 * docs/architecture.md E3).
	 */
	protected $backend;
	/**
	 * The engine release that rendered it on the local path
	 * (LocalConverter::engineVersion()); NULL for the sidecar, which does not
	 * report it, and for rows from before the column. See
	 * ConversionService::isCurrent().
	 */
	protected $engineVersion;
	protected $formatVersion;
	/**
	 * For the search provider (E17), from meta.json - see
	 * ConversionService::searchFields(). NULL for a score without a title
	 * and for rows from before the columns that the repair step could not
	 * fill.
	 */
	protected $title;
	protected $composer;
	protected $searchText;
	/**
	 * From the conversion, so that a status poll does not decode meta.json
	 * (up to 250 KB) for one number (ConversionService::getPageCount()).
	 * NULL for rows from before the columns until BackfillScoreCounts or the
	 * first read fills them.
	 */
	protected $pageCount;
	protected $measureCount;
	/**
	 * The state of a run on the sidecar path between two steps, whoever
	 * takes them - cron or a viewer's status request. Written only through
	 * ConversionService; what each means is in
	 * Migration\Version000103Date20261229120000.
	 */
	protected $nextStepAt = 0;
	protected $sidecarJob;
	protected $sidecarDeadline = 0;
	protected $fetchedFiles = 0;
	protected $busyRetries = 0;
	protected $createdAt;
	protected $updatedAt;

	public function __construct() {
		$this->addType('fileId', Types::INTEGER);
		$this->addType('formatVersion', Types::INTEGER);
		$this->addType('pageCount', Types::INTEGER);
		$this->addType('measureCount', Types::INTEGER);
		$this->addType('nextStepAt', Types::INTEGER);
		$this->addType('sidecarDeadline', Types::INTEGER);
		$this->addType('fetchedFiles', Types::INTEGER);
		$this->addType('busyRetries', Types::INTEGER);
		$this->addType('createdAt', Types::DATETIME);
		$this->addType('updatedAt', Types::DATETIME);
	}
}
