<?php

declare(strict_types=1);

namespace OCA\ScoreView\BackgroundJob;

use OCA\ScoreView\Db\ScoreConversion;
use OCA\ScoreView\Db\ScoreVariant;
use OCA\ScoreView\Service\ConversionBackend;
use OCA\ScoreView\Service\ConversionConfig;
use OCA\ScoreView\Service\ConversionService;
use OCA\ScoreView\Service\ConverterException;
use OCA\ScoreView\Service\LocalConverter;
use OCA\ScoreView\Service\LocalConverterException;
use OCA\ScoreView\Service\ScoreFiles;
use OCA\ScoreView\Service\SidecarBusyException;
use OCA\ScoreView\Service\SidecarClient;
use OCA\ScoreView\Service\SidecarException;
use OCA\ScoreView\Service\SidecarResult;
use OCA\ScoreView\Service\VariantService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJobList;
use OCP\BackgroundJob\QueuedJob;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\IAppConfig;
use OCP\ITempManager;
use Psr\Log\LoggerInterface;

/**
 * Läuft NICHT über <background-jobs> in info.xml (das wäre für periodische
 * Jobs ohne eigenes Argument gedacht), sondern wird pro Datei gezielt über
 * IJobList::add() eingereiht - siehe Listener\ScoreFileListener und
 * Controller\ConversionController.
 *
 * Hier faellt die Entscheidung zwischen den beiden Konvertierungswegen
 * (Service\ConversionBackend, siehe docs/architecture.md E3) - und zwar nur
 * hier, in path(): alles danach ist wieder gemeinsam, weil beide Wege
 * dieselben Artefakte in denselben Cache legen.
 *
 * Auf dem Sidecar-Weg reicht dieser Job die Konvertierung nur ein und
 * übergibt das Pollen sofort an PollConversionJob (siehe dort) - er selbst
 * läuft in Millisekunden durch und blockiert die Job-Queue nicht (ein
 * blockierender sleep()-Poll-Loop hier wuerde bis zu 300s lang die gesamte
 * Job-Queue der Instanz belegen). Auf dem lokalen Weg gibt es nichts
 * einzureichen und nichts zu pollen; siehe convertLocally().
 *
 * With the sidecar the same steps are also taken by the status requests of an
 * open viewer, through advance(): the usual cron runs every five minutes, and
 * a run needs it twice. Which steps those are is again decided by path().
 */
class ConvertScoreJob extends QueuedJob {
	// Gesamt-Obergrenze für die Konvertierung inkl. aller Poll-Zyklen in
	// PollConversionJob, unabhängig vom Sidecar-eigenen Timeout - falls der
	// Sidecar selbst nicht erreichbar ist/hängt, soll die Konvertierung
	// trotzdem irgendwann in status=error münden statt endlos zu pollen.
	private const MAX_TOTAL_SECONDS = 300;

	/**
	 * Wie oft eine Partitur beim ausgelasteten Sidecar (volle Warteschlange,
	 * Service\SidecarBusyException) erneut eingereicht wird, bevor sie mit
	 * ERROR_SIDECAR_BUSY endet. Bei den 30 s, die der Sidecar nennt, sind das
	 * mindestens zehn Minuten, mit dem Cron-Takt der Instanz eher mehr - genug,
	 * dass ein Stapel-Upload abgearbeitet ist; und eine Grenze, damit ein
	 * dauerhaft ueberlasteter Sidecar nicht endlos Jobs nachzieht.
	 */
	public const MAX_BUSY_RETRIES = 20;

	/**
	 * Grenzen fuer die Wartezeit bis zum Neuversuch. Unten, damit ein
	 * `Retry-After: 0` keine Schleife im Cron-Takt ergibt; oben weit unter
	 * ConversionService::STALE_AFTER_SECONDS, damit eine Warterunde nie fuer
	 * einen toten Lauf gehalten wird.
	 */
	private const MIN_BUSY_DELAY_SECONDS = 15;
	private const MAX_BUSY_DELAY_SECONDS = 300;

	/**
	 * How long a status request may go on downloading artifacts. A long score
	 * is fetched over several requests instead of holding one PHP process
	 * (and the viewer's answer) for all of its pages.
	 */
	private const REQUEST_DOWNLOAD_SECONDS = 5;

	/**
	 * A score that has just failed is not submitted again from a request
	 * before this: the viewer asks once more right after an error, and each
	 * of these questions would otherwise start a run. As long as
	 * ConversionController::REQUEUE_INTERVAL_SECONDS, so that a visitor's
	 * retry has been counted by then (S12). A stale run did not fail - it
	 * may start over at once.
	 */
	private const RETRY_ERROR_AFTER_SECONDS = 60;

	public function __construct(
		ITimeFactory $time,
		private IRootFolder $rootFolder,
		private ConversionService $conversionService,
		private ConversionBackend $backend,
		private SidecarClient $sidecarClient,
		private LocalConverter $localConverter,
		private IJobList $jobList,
		private IAppConfig $appConfig,
		private ITempManager $tempManager,
		private LoggerInterface $logger,
		private VariantService $variantService,
		private SidecarResult $sidecarResult,
	) {
		parent::__construct($time);
		// One conversion at a time across all cron processes. A local run
		// takes 130-250 MB, and webcron or overlapping system cron runs would
		// otherwise start as many at once as there are processes - on a small
		// server, the opened setlist that queues all its pieces is exactly
		// that case. Variants (convertVariant) run inside their own request
		// and are not affected; on the sidecar path a run only hands over.
		$this->setAllowParallelRuns(false);
	}

	/**
	 * A display variant (docs/architecture.md E19), engraved now, inside the
	 * request that asked for it - Controller\VariantController calls this
	 * on a row it has claimed. Here, and only here, as for the base: which
	 * path converts is decided in this class (E3).
	 *
	 * Synchronous on purpose. The base conversion waits for the next cron
	 * run, which is minutes with system cron and longer with AJAX cron; for
	 * a switch to "my part only" that is too long, and a run takes 3-4 s with
	 * a hard time limit. Both paths engrave with the engine - locally in a
	 * child process, on the sidecar in one call to it. A sidecar that
	 * converts with MuseScore itself engraves none - stock MuseScore lacks
	 * what a variant needs (ConversionBackend::supportsVariants()) - so the
	 * row ends with a code that says so.
	 *
	 * The outcome is written to the row; nothing is thrown.
	 */
	public function convertVariant(File $node, ScoreVariant $variant): void {
		if (!$this->backend->supportsVariants()) {
			$this->variantService->markError($variant, 'The configured conversion path engraves no display variants.', ScoreVariant::ERROR_UNSUPPORTED);
			return;
		}
		if (ConversionConfig::exceedsMaxScoreBytes($this->appConfig, $node->getSize())) {
			$this->variantService->markError($variant, $this->tooLargeMessage($node), ScoreConversion::ERROR_TOO_LARGE);
			return;
		}

		$this->path()['variant']($node, $variant);
	}

	/**
	 * The one place that picks the conversion path (E3) - for the base and
	 * for a variant alike, so the two cannot disagree about which path an
	 * instance is on. Everything before it (size limit, guards) and after it
	 * (markReady, the cache) is the same for both paths.
	 *
	 * `base` gets the job's own argument as well: the sidecar path needs it
	 * to schedule a retry when the sidecar is busy.
	 *
	 * `advance` is what a status request may do for the base. Nothing on the
	 * local path: a run there is the whole conversion, and no request waits
	 * for one.
	 *
	 * @return array{base: \Closure(ScoreConversion, File, array{userId: string, fileId: int, busyRetry: int}): void, variant: \Closure(File, ScoreVariant): void, advance: \Closure(File, string, bool): void}
	 */
	private function path(): array {
		return $this->backend->isLocal()
			? ['base' => $this->convertLocally(...), 'variant' => $this->convertVariantLocally(...), 'advance' => static function (): void {
			}]
			: ['base' => $this->submitToSidecar(...), 'variant' => $this->convertVariantInSidecar(...), 'advance' => $this->advanceInSidecar(...)];
	}

	/**
	 * Takes the next step of a conversion from within a viewer's status
	 * request, if there is one that needs no waiting - so that an open viewer
	 * gets its score without cron. Everything stays listed for cron as well;
	 * whoever comes first takes the step (ConversionService::claim()).
	 *
	 * The outcome is in the row; the caller reads it again. Nothing is thrown.
	 *
	 * @param string $userId whose file tree the listed job names, as queued
	 * @param bool $mayStart whether a new run may be started, not only a
	 *                       running one continued - ConversionController decides (a visitor's allowance, S12)
	 */
	public function advance(File $node, string $userId, bool $mayStart): void {
		try {
			$this->path()['advance']($node, $userId, $mayStart);
		} catch (\Throwable $e) {
			// Cron has the same step still listed.
			$this->logger->error('ScoreView: a status request could not advance fileId={fileId}: {message}', [
				'fileId' => $node->getId(),
				'message' => $e->getMessage(),
				'exception' => $e,
			]);
		}
	}

	private function advanceInSidecar(File $node, string $userId, bool $mayStart): void {
		$fileId = $node->getId();
		$conversion = $this->conversionService->find($fileId, $node->getEtag());

		if ($conversion !== null && $conversion->getStatus() === ScoreConversion::STATUS_PROCESSING && $conversion->getSidecarJob() !== null) {
			$listed = PollConversionJob::argumentFor($conversion);
			if ($this->sidecarResult->step($conversion, self::REQUEST_DOWNLOAD_SECONDS)) {
				$this->jobList->remove(PollConversionJob::class, $listed);
			}
			return;
		}

		$due = $conversion !== null && $this->conversionService->isDueForSubmission($conversion);
		if (!$due && (!$mayStart || !$this->isWanted($conversion) || $this->hasJustFailed($conversion))) {
			return;
		}
		if ($this->beginRun($node, $conversion, $userId, $fileId, 0)) {
			// This request did what the listed job was for. Left in the list,
			// it would run a score that failed a second time.
			$this->jobList->remove(self::class, ['userId' => $userId, 'fileId' => $fileId]);
		}
	}

	/**
	 * needsConversion(), and besides it a finished score whose files are gone
	 * from the cache: the status endpoint calls that one pending and queues
	 * this job, so skipping it as finished would leave it pending for good.
	 * Not part of needsConversion(), which a set list asks for every piece -
	 * this looks into the storage.
	 */
	private function isWanted(?ScoreConversion $conversion): bool {
		return $conversion === null
			|| $this->conversionService->needsConversion($conversion)
			|| ($conversion->getStatus() === ScoreConversion::STATUS_READY && !$this->conversionService->hasArtifacts($conversion));
	}

	private function hasJustFailed(?ScoreConversion $conversion): bool {
		return $conversion !== null
			&& $conversion->getStatus() === ScoreConversion::STATUS_ERROR
			&& $conversion->getErrorCode() !== ScoreConversion::ERROR_STALE
			&& $this->time->getTime() - $conversion->getUpdatedAt()->getTimestamp() < self::RETRY_ERROR_AFTER_SECONDS;
	}

	/**
	 * The local half of convertVariant(): the converter needs real paths,
	 * for the score and for the base's timing and measures.
	 */
	private function convertVariantLocally(File $node, ScoreVariant $variant): void {
		$scorePath = null;
		$baseDir = null;
		try {
			$scorePath = $this->copyToTempFile($node);
			$baseDir = $this->tempManager->getTemporaryFolder('scoreview-base');
			if ($baseDir === false) {
				throw new \RuntimeException('No temporary directory available for the base artifacts.');
			}
			// The converter checks the variant against the base's timing and
			// measures. IAppData need not be a local directory (object
			// storage), so they go to a temporary one first.
			foreach (['timing' => 'timing.json', 'measures' => 'measures.json'] as $name => $file) {
				$content = $this->conversionService->readArtifact($variant->getFileId(), $variant->getEtag(), $name);
				if (file_put_contents($baseDir . '/' . $file, $content) !== strlen($content)) {
					throw self::tempWriteFailed($baseDir . '/' . $file);
				}
			}
			$artifacts = $this->localConverter->convertVariant($scorePath, $variant->getVariant(), $baseDir);
			$this->variantService->markReady(
				$variant,
				$artifacts['pages'],
				$artifacts['timing'],
				$artifacts['measures'],
				$artifacts['meta'],
				$this->localConverter->engineVersion(),
			);
		} catch (\Throwable $e) {
			$this->failVariant($variant, 'ScoreView: variant {variant} failed for fileId={fileId}: {message}', $e);
		} finally {
			if ($scorePath !== null) {
				@unlink($scorePath);
			}
			if (is_string($baseDir)) {
				@unlink($baseDir . '/timing.json');
				@unlink($baseDir . '/measures.json');
				@rmdir($baseDir);
			}
		}
	}

	/**
	 * The sidecar half of convertVariant(): the score goes as a stream, the
	 * base's timing and measures as strings - no temporary files here, the
	 * sidecar has its own working directory.
	 */
	private function convertVariantInSidecar(File $node, ScoreVariant $variant): void {
		try {
			$timing = $this->conversionService->readArtifact($variant->getFileId(), $variant->getEtag(), 'timing');
			$measures = $this->conversionService->readArtifact($variant->getFileId(), $variant->getEtag(), 'measures');
			$stream = $node->fopen('rb');
			if ($stream === false) {
				throw new SidecarException('Score could not be opened for reading.');
			}
			try {
				$artifacts = $this->sidecarClient->convertVariant($stream, $node->getName(), $variant->getVariant(), $timing, $measures);
			} finally {
				if (is_resource($stream)) {
					fclose($stream);
				}
			}
			$this->variantService->markReady(
				$variant,
				$artifacts['pages'],
				$artifacts['timing'],
				$artifacts['measures'],
				$artifacts['meta'],
				$artifacts['engine'],
			);
		} catch (\Throwable $e) {
			$this->failVariant($variant, 'ScoreView: variant {variant} failed in the sidecar for fileId={fileId}: {message}', $e);
		}
	}

	/**
	 * `busyRetry` steht nur im Argument eines Neuversuchs nach ausgelastetem
	 * Sidecar (retryWhenBusy()).
	 *
	 * @param array{userId: string, fileId: int, busyRetry?: int} $argument
	 */
	protected function run($argument): void {
		$userId = $argument['userId'];
		$fileId = (int)$argument['fileId'];
		$busyRetry = (int)($argument['busyRetry'] ?? 0);

		$node = $this->resolveNode($userId, $fileId);
		if ($node === null) {
			$this->logger->warning('ScoreView: file fileId={fileId} for userId={userId} not found, job skipped.', [
				'fileId' => $fileId,
				'userId' => $userId,
			]);
			return;
		}

		$conversion = $this->conversionService->find($fileId, $node->getEtag());
		if ($conversion !== null) {
			// Der eigene Neuversuch findet den Datensatz absichtlich auf
			// `pending` vor (markWaiting() unten) - der Guard gilt fuer ihn nur
			// umgekehrt: Steht der Datensatz NICHT mehr auf pending, hat ihn
			// inzwischen jemand anders uebernommen (Neu konvertieren, ein neuer
			// Upload, der Statusendpunkt nach stale, ein offener Viewer), und
			// dieser Versuch ist hinfaellig. Ebenso, wenn ein Viewer den
			// Neuversuch schon gemacht hat und wieder abgewiesen wurde: Dann
			// steht `next_step_at` in der Zukunft, und dafuer ist ein eigener
			// Job eingereiht.
			if ($busyRetry > 0) {
				if ($conversion->getStatus() !== ScoreConversion::STATUS_PENDING || $conversion->getNextStepAt() > $this->time->getTime()) {
					return;
				}
			} elseif (!$this->isWanted($conversion)
				&& ($this->backend->isLocal() || !$this->conversionService->isDueForSubmission($conversion))) {
				// Bereits angestoßen oder fertig (z.B. NodeCreatedEvent UND
				// NodeWrittenEvent für denselben Upload, oder Status-Endpunkt hat
				// zwischenzeitlich schon selbst nachgelegt) - nicht doppelt tun.
				// "ready" allein reicht dafuer nicht: ein Datensatz kann ready
				// UND veraltet sein (ConversionService::isCurrent()), und genau
				// fuer diesen Fall reicht der Statusendpunkt den Job ein.
				if (!$this->backend->isLocal() && $this->isBeingSubmitted($conversion)) {
					// By a request, right now. Should that process die before
					// the sidecar has the score, this entry is all that is
					// left of the run - so it looks again afterwards.
					$this->jobList->scheduleAfter(self::class, $conversion->getNextStepAt(), $argument);
				}
				return;
			}
		} elseif ($busyRetry > 0) {
			// Der Datensatz ist weg (Neu konvertieren, neue Fassung der
			// Datei mit anderem etag) - wer ihn verworfen hat, hat auch
			// einen eigenen Job eingereiht.
			return;
		}

		$this->beginRun($node, $conversion, $userId, $fileId, $busyRetry);
	}

	private function isBeingSubmitted(ScoreConversion $conversion): bool {
		return $conversion->getStatus() === ScoreConversion::STATUS_PROCESSING
			&& $conversion->getSidecarJob() === null
			&& $conversion->getNextStepAt() > $this->time->getTime();
	}

	/**
	 * Runs a conversion the caller has found to be needed - the job in cron
	 * and, on the sidecar path, a status request (advance()). There both may
	 * come at once, so the row is claimed first; on the local path only the
	 * job gets here, one at a time.
	 *
	 * @param ?ScoreConversion $conversion the row as the caller read it
	 * @return bool false when another process was quicker
	 */
	private function beginRun(File $node, ?ScoreConversion $conversion, string $userId, int $fileId, int $busyRetry): bool {
		$shared = !$this->backend->isLocal();
		if ($conversion === null) {
			$conversion = $this->conversionService->createPending($fileId, $node->getEtag(), $shared);
			if ($conversion === null) {
				return false;
			}
		} elseif ($shared && !$this->conversionService->claim($conversion)) {
			return false;
		}
		// A row turned away before keeps its count, whoever submits it again;
		// the job's own argument is what a row from before the column has.
		if ($conversion->getStatus() === ScoreConversion::STATUS_PENDING) {
			$busyRetry = max($busyRetry, $conversion->getBusyRetries());
		}

		if (ConversionConfig::exceedsMaxScoreBytes($this->appConfig, $node->getSize())) {
			$this->conversionService->markError($conversion, $this->tooLargeMessage($node), ScoreConversion::ERROR_TOO_LARGE);
			return true;
		}

		$this->conversionService->markProcessing($conversion);
		$this->path()['base']($conversion, $node, ['userId' => $userId, 'fileId' => $fileId, 'busyRetry' => $busyRetry]);
		return true;
	}

	/**
	 * Der Sidecar-Weg: einreichen und das Pollen an PollConversionJob
	 * uebergeben (siehe Klassenkommentar).
	 *
	 * @param array{userId: string, fileId: int, busyRetry: int} $job
	 */
	private function submitToSidecar(ScoreConversion $conversion, File $node, array $job): void {
		['userId' => $userId, 'fileId' => $fileId, 'busyRetry' => $busyRetry] = $job;
		try {
			// fopen() statt getContent(): der Inhalt geht als Stream an Guzzle,
			// nicht als PHP-String (siehe SidecarClient::submitConversion()).
			$stream = $node->fopen('rb');
			if ($stream === false) {
				throw new SidecarException('Score could not be opened for reading.');
			}
			$jobId = $this->sidecarClient->submitConversion($stream, $node->getName(), $this->backend->sidecarRenderer());
		} catch (SidecarBusyException $e) {
			$this->retryWhenBusy($conversion, $userId, $fileId, $busyRetry, $e);
			return;
		} catch (\Throwable $e) {
			$this->fail($conversion, 'ScoreView: submitting to the sidecar failed for fileId={fileId}: {message}', $e);
			return;
		}

		if (!$this->conversionService->keepClaim($conversion)) {
			return;
		}
		$this->conversionService->markSubmitted($conversion, $jobId, $this->time->getTime() + self::MAX_TOTAL_SECONDS);
		$this->jobList->add(PollConversionJob::class, PollConversionJob::argumentFor($conversion));
	}

	/**
	 * Der Sidecar ist erreichbar, aber ausgelastet: Die Konvertierung bleibt
	 * offen und wird spaeter erneut eingereicht, statt als Fehler zu enden.
	 *
	 * Bewusst KEIN markError(): Jeder Fehlercode geht beim naechsten
	 * Statusabruf durch ClientFallback::noteConversionError(), und ein
	 * Infrastrukturcode schaltete fuer alle auf den Browser um - fuer einen
	 * Dienst, der nur gerade viel zu tun hat. So erfaehrt der Rueckfall
	 * davon gar nichts; der Viewer sieht `pending` und wartet.
	 *
	 * Der Datensatz geht zurueck auf `pending` (markWaiting setzt dabei
	 * updated_at neu): Jede Warterunde ist ein Lebenszeichen, isStale()
	 * greift erst, wenn die Kette abreisst. Erst nach MAX_BUSY_RETRIES endet
	 * es mit einem eigenen, ehrlichen Code, der weder die Partitur noch die
	 * Instanz beschuldigt.
	 */
	private function retryWhenBusy(ScoreConversion $conversion, string $userId, int $fileId, int $busyRetry, SidecarBusyException $e): void {
		if ($busyRetry >= self::MAX_BUSY_RETRIES) {
			$this->logger->warning('ScoreView: sidecar still busy after {retries} retries, giving up on fileId={fileId}.', [
				'retries' => $busyRetry,
				'fileId' => $fileId,
			]);
			$this->conversionService->markError($conversion, $e->getMessage(), ScoreConversion::ERROR_SIDECAR_BUSY);
			return;
		}
		$delay = max(self::MIN_BUSY_DELAY_SECONDS, min(self::MAX_BUSY_DELAY_SECONDS, $e->getRetryAfterSeconds()));
		$this->conversionService->markWaiting($conversion, $delay, $busyRetry + 1);
		$this->jobList->scheduleAfter(self::class, $this->time->getTime() + $delay, [
			'userId' => $userId,
			'fileId' => $fileId,
			'busyRetry' => $busyRetry + 1,
		]);
		$this->logger->info('ScoreView: sidecar busy, retrying fileId={fileId} in {delay} s (attempt {retry}).', [
			'fileId' => $fileId,
			'delay' => $delay,
			'retry' => $busyRetry + 1,
		]);
	}

	/**
	 * Der lokale Weg laeuft vollstaendig in DIESEM Job - es gibt nichts zu
	 * pollen, also auch keinen PollConversionJob.
	 *
	 * Dass er dabei blockiert, ist vertretbar und anders als beim Sidecar:
	 * dort wartet die App auf einen fremden Dienst mit unbekannter
	 * Warteschlange (bis zu 300 s, siehe MAX_TOTAL_SECONDS), hier auf einen
	 * eigenen Kindprozess mit gemessenen 0,7-2,9 s und harter Zeitgrenze
	 * (Service\LocalConverter). Ein Poll-Umweg ueber die Job-Queue waere
	 * dafuer mehr Wartezeit als Arbeit.
	 *
	 * @param array{userId: string, fileId: int, busyRetry: int} $job unused: nothing to retry or poll here
	 */
	private function convertLocally(ScoreConversion $conversion, File $node, array $job): void {
		$temporaryPath = null;
		try {
			$temporaryPath = $this->copyToTempFile($node);
			$artifacts = $this->localConverter->convert($temporaryPath);
			$this->conversionService->markReady(
				$conversion,
				$artifacts['pages'],
				$artifacts['midi'],
				$artifacts['timing'],
				$artifacts['measures'],
				$artifacts['meta'],
				ConversionBackend::LOCAL,
				$this->localConverter->engineVersion(),
			);
		} catch (\Throwable $e) {
			$this->fail($conversion, 'ScoreView: local conversion failed for fileId={fileId}: {message}', $e);
		} finally {
			if ($temporaryPath !== null) {
				@unlink($temporaryPath);
			}
		}
	}

	/** Logs a failed base run and ends its row with the thrown code. */
	private function fail(ScoreConversion $conversion, string $logMessage, \Throwable $e): void {
		$this->logger->error($logMessage, [
			'fileId' => $conversion->getFileId(),
			'message' => $e->getMessage(),
			'exception' => $e,
		]);
		$this->conversionService->markError($conversion, $e->getMessage(), ConverterException::codeOf($e));
	}

	/** Logs a failed variant run and ends its row with the thrown code. */
	private function failVariant(ScoreVariant $variant, string $logMessage, \Throwable $e): void {
		$this->logger->error($logMessage, [
			'variant' => $variant->getVariant(),
			'fileId' => $variant->getFileId(),
			'message' => $e->getMessage(),
			'exception' => $e,
		]);
		$this->variantService->markError($variant, $e->getMessage(), ConverterException::codeOf($e));
	}

	private function tooLargeMessage(File $node): string {
		return sprintf('File is %d bytes, larger than the limit of %d bytes.', $node->getSize(), ConversionConfig::maxScoreBytes($this->appConfig));
	}

	/**
	 * Der Konverter braucht einen echten Pfad im Dateisystem - die Partitur
	 * kann aber auf einem beliebigen Storage liegen (Objektspeicher, externer
	 * Mount), wo es keinen gibt. Kopiert wird als Stream, nicht ueber
	 * getContent(): der Inhalt soll nie als PHP-String im Speicher stehen.
	 *
	 * The copy is checked: on a full temp directory it ends short, and the
	 * converter would then fail on a truncated score - `conversion_failed`,
	 * blaming a score that is fine. A short copy is the server's fault, so
	 * it ends as `local_unavailable`, and the browser takes over (E7) until
	 * the next check of the runtime.
	 *
	 * @throws \RuntimeException
	 */
	private function copyToTempFile(File $node): string {
		$target = $this->tempManager->getTemporaryFile(ScoreFiles::EXTENSION);
		if ($target === false) {
			throw new \RuntimeException('No temporary file name available for the score.');
		}
		$source = $node->fopen('rb');
		if ($source === false) {
			throw new \RuntimeException('Score could not be opened for reading.');
		}
		$sink = fopen($target, 'wb');
		if ($sink === false) {
			fclose($source);
			throw new \RuntimeException('Temporary file could not be written.');
		}
		try {
			// false on a short write; plain files are unbuffered, so nothing
			// is left to fail in fclose. Silenced: the notice PHP raises says
			// less than the exception below, which is logged with the run.
			$copied = @stream_copy_to_stream($source, $sink);
		} finally {
			fclose($source);
			fclose($sink);
		}
		if ($copied === false) {
			@unlink($target);
			throw self::tempWriteFailed($target);
		}
		return $target;
	}

	private static function tempWriteFailed(string $path): LocalConverterException {
		return new LocalConverterException(
			sprintf('Could not write the temporary file %s - is the temporary directory full?', $path),
			errorCode: ScoreConversion::ERROR_LOCAL_UNAVAILABLE,
		);
	}

	private function resolveNode(string $userId, int $fileId): ?File {
		try {
			$node = $this->rootFolder->getUserFolder($userId)->getFirstNodeById($fileId);
		} catch (\Throwable) {
			return null;
		}
		// A folder id has no score to convert; treated like a missing file.
		return $node instanceof File ? $node : null;
	}
}
