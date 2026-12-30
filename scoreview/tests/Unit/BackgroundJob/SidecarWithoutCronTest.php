<?php

declare(strict_types=1);

namespace OCA\ScoreView\Tests\Unit\BackgroundJob;

use OCA\ScoreView\BackgroundJob\ConvertScoreJob;
use OCA\ScoreView\BackgroundJob\PollConversionJob;
use OCA\ScoreView\Controller\ConversionController;
use OCA\ScoreView\Db\ScoreConversion;
use OCA\ScoreView\Db\ScoreConversionMapper;
use OCA\ScoreView\Middleware\DirectAccessContext;
use OCA\ScoreView\Service\ArtifactStore;
use OCA\ScoreView\Service\ClientFallback;
use OCA\ScoreView\Service\ConversionBackend;
use OCA\ScoreView\Service\ConversionService;
use OCA\ScoreView\Service\LocalConverter;
use OCA\ScoreView\Service\PublicShareGrant;
use OCA\ScoreView\Service\ShareConversionQuota;
use OCA\ScoreView\Service\SidecarBusyException;
use OCA\ScoreView\Service\SidecarClient;
use OCA\ScoreView\Service\SidecarException;
use OCA\ScoreView\Service\SidecarResult;
use OCA\ScoreView\Service\SoundFontService;
use OCA\ScoreView\Service\VariantService;
use OCA\ScoreView\Tests\Unit\Controller\ScoreDoubles;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\IJobList;
use OCP\DB\Exception as DbException;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\Files\SimpleFS\ISimpleFile;
use OCP\Files\SimpleFS\ISimpleFolder;
use OCP\IAppConfig;
use OCP\ICacheFactory;
use OCP\IL10N;
use OCP\IRequest;
use OCP\ITempManager;
use OCP\IURLGenerator;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

/**
 * The sidecar path as a whole: the status endpoint, both jobs and the
 * conversion rows run for real; only the table, the job list, the artifact
 * folder and the sidecar are doubles that behave like the originals. That
 * is the point: what is promised here - one submission, one result, whoever
 * asks and whenever cron runs - lies between the classes, not in one.
 *
 * No memory cache anywhere: the promise must hold without one.
 */
class SidecarWithoutCronTest extends TestCase {
	use ScoreDoubles;

	private int $now = 1_000_000;
	private ConversionTable $table;
	private FakeSidecar $sidecar;
	/** @var array<string, string> file name => content */
	private array $files = [];
	/** @var array<string, int> how often each artifact was written */
	private array $writes = [];
	/** @var list<array{class: class-string, argument: array, runAfter: int}> */
	private array $jobs = [];
	private string $backend = ConversionBackend::SIDECAR;
	private bool $visitor = false;
	private int $allowance = 20;
	private int $consumed = 0;

	protected function setUp(): void {
		$this->table = new ConversionTable();
		$this->sidecar = new FakeSidecar(fn () => $this->now, function (int $seconds): void {
			$this->now += $seconds;
		});
	}

	// --- The world around the real classes ----------------------------------

	private function time(): ITimeFactory {
		$time = $this->createMock(ITimeFactory::class);
		$time->method('getTime')->willReturnCallback(fn () => $this->now);
		$time->method('getDateTime')->willReturnCallback(fn () => (new \DateTime())->setTimestamp($this->now));
		return $time;
	}

	private function backend(): ConversionBackend {
		$config = $this->createMock(IAppConfig::class);
		$config->method('getValueString')->willReturnCallback(
			fn (string $app, string $key, string $default = '') => $key === ConversionBackend::CONFIG_KEY ? $this->backend : $default);
		return new ConversionBackend($config);
	}

	private function store(): ArtifactStore {
		$folder = $this->createMock(ISimpleFolder::class);
		$folder->method('fileExists')->willReturnCallback(fn (string $name) => isset($this->files[$name]));
		$folder->method('newFile')->willReturnCallback(function (string $name, $content = null) {
			$this->files[$name] = $content;
			$this->writes[$name] = ($this->writes[$name] ?? 0) + 1;
			return $this->createMock(ISimpleFile::class);
		});
		$folder->method('getFile')->willReturnCallback(function (string $name) {
			if (!isset($this->files[$name])) {
				throw new NotFoundException($name);
			}
			$file = $this->createMock(ISimpleFile::class);
			$file->method('getContent')->willReturn($this->files[$name]);
			$file->method('putContent')->willReturnCallback(function ($content) use ($name): void {
				$this->files[$name] = $content;
				$this->writes[$name]++;
			});
			$file->method('delete')->willReturnCallback(function () use ($name): void {
				unset($this->files[$name]);
			});
			return $file;
		});
		$store = $this->getMockBuilder(ArtifactStore::class)->disableOriginalConstructor()
			->onlyMethods(['folder', 'folderOrCreate', 'delete'])->getMock();
		$store->method('folder')->willReturn($folder);
		$store->method('folderOrCreate')->willReturn($folder);
		return $store;
	}

	private function conversions(): ConversionService {
		return new ConversionService($this->table, $this->store(), $this->time(),
			$this->createMock(VariantService::class), $this->backend(), $this->createMock(LocalConverter::class));
	}

	/** Behaves like core's list: one entry per class and argument. */
	private function jobList(): IJobList {
		$put = function (string $class, array $argument, int $runAfter): void {
			$this->take($class, $argument);
			$this->jobs[] = ['class' => $class, 'argument' => $argument, 'runAfter' => $runAfter];
		};
		$list = $this->createMock(IJobList::class);
		$list->method('add')->willReturnCallback(fn ($class, $argument) => $put($class, $argument, 0));
		$list->method('scheduleAfter')->willReturnCallback(fn ($class, $after, $argument) => $put($class, $argument, $after));
		$list->method('remove')->willReturnCallback(fn ($class, $argument) => $this->take($class, $argument));
		$list->method('has')->willReturnCallback(fn ($class, $argument) => $this->listed($class, $argument) !== []);
		return $list;
	}

	private function take(string $class, array $argument): void {
		$this->jobs = array_values(array_filter($this->jobs, static fn (array $j) => $j['class'] !== $class || $j['argument'] !== $argument));
	}

	/** @return list<array> */
	private function listed(string $class, ?array $argument = null): array {
		return array_values(array_filter($this->jobs, static fn (array $j) => $j['class'] === $class && ($argument === null || $j['argument'] === $argument)));
	}

	private function score(): File {
		$file = $this->scoreDouble();
		$file->method('getId')->willReturn(42);
		$file->method('getEtag')->willReturn('etag1');
		$file->method('getSize')->willReturn(30_000);
		$file->method('fopen')->willReturnCallback(static fn () => fopen('php://memory', 'rb+'));
		$file->method('getParent')->willReturn($this->createMock(Folder::class));
		return $file;
	}

	private function convertJob(): ConvertScoreJob {
		$folder = $this->createMock(Folder::class);
		$folder->method('getFirstNodeById')->willReturn($this->score());
		$root = $this->createMock(IRootFolder::class);
		$root->method('getUserFolder')->willReturn($folder);
		$config = $this->createMock(IAppConfig::class);
		$config->method('getValueInt')->willReturnArgument(2);
		return new ConvertScoreJob($this->time(), $root, $this->conversions(), $this->backend(), $this->sidecar,
			$this->createMock(LocalConverter::class), $this->jobList(), $config, $this->createMock(ITempManager::class),
			$this->createMock(LoggerInterface::class), $this->createMock(VariantService::class), $this->sidecarResult());
	}

	private function pollJob(): PollConversionJob {
		return new PollConversionJob($this->time(), $this->conversions(), $this->sidecarResult(), $this->jobList());
	}

	private function sidecarResult(): SidecarResult {
		return new SidecarResult($this->time(), $this->conversions(), $this->sidecar, $this->createMock(LoggerInterface::class));
	}

	/** One status request of a viewer, in a process of its own. */
	private function poll(): array {
		$access = $this->createMock(DirectAccessContext::class);
		$access->method('shareGrant')->willReturn($this->visitor ? new PublicShareGrant('anna', null, false, 'digest') : null);
		$quota = $this->createMock(ShareConversionQuota::class);
		$quota->method('consume')->willReturnCallback(function (): bool {
			if ($this->consumed >= $this->allowance) {
				return false;
			}
			$this->consumed++;
			return true;
		});
		$resolver = $this->resolverDouble();
		$resolver->method('resolveOwnNode')->willReturn($this->score());
		$resolver->method('currentUserId')->willReturn('anna');
		$resolver->method('attributionUserId')->willReturn('anna');
		$fallback = $this->createMock(ClientFallback::class);
		$fallback->method('noteConversionError')->willReturnCallback(static fn (?string $code) => $code === ScoreConversion::ERROR_SIDECAR_UNREACHABLE);
		$urls = $this->createMock(IURLGenerator::class);
		$urls->method('linkToRoute')->willReturnArgument(0);
		$l = $this->createMock(IL10N::class);
		$l->method('t')->willReturnArgument(0);
		$config = $this->createMock(IAppConfig::class);
		$config->method('getValueInt')->willReturnArgument(2);
		$config->method('getValueString')->willReturnArgument(2);
		$controller = new ConversionController($this->createMock(IRequest::class), $resolver, $this->conversions(), $fallback,
			$this->createMock(LocalConverter::class), $this->jobList(), $urls, $config, $l,
			$this->createMock(SoundFontService::class), $this->backend(), $this->createMock(ICacheFactory::class),
			$access, $quota, $this->convertJob());
		return $controller->status(42)->getData();
	}

	/** One cron pass: everything that is due now, each job once. */
	private function cron(): void {
		foreach ($this->jobs as $entry) {
			if ($entry['runAfter'] > $this->now) {
				continue;
			}
			$this->take($entry['class'], $entry['argument']);
			$job = $entry['class'] === ConvertScoreJob::class ? $this->convertJob() : $this->pollJob();
			(new \ReflectionMethod($job, 'run'))->invoke($job, $entry['argument']);
		}
	}

	// --- The problem --------------------------------------------------------

	public function testAnOpenViewerGetsTheScoreWithoutAnyCronRun(): void {
		$this->sidecar->seconds = 4;
		$opened = $this->now;

		// The viewer's own rhythm (src/lib/conversionPoll.js).
		foreach ([0, 2, 2, 2, 4, 4] as $wait) {
			$this->now += $wait;
			$body = $this->poll();
			if ($body['status'] === ScoreConversion::STATUS_READY) {
				break;
			}
		}

		$this->assertSame(ScoreConversion::STATUS_READY, $body['status']);
		$this->assertLessThanOrEqual(15, $this->now - $opened);
		$this->assertSame(1, $this->sidecar->submitted);
		$this->assertStoredOnce();
		// Nothing is left for a cron that may never come.
		$this->assertSame([], $this->jobs);
	}

	// --- Several at once -----------------------------------------------------

	private function assertStoredOnce(): void {
		$this->assertEquals(['score.mid' => 1, 'timing.json' => 1, 'measures.json' => 1, 'meta.json' => 1, 'page-1.svg' => 1, 'page-2.svg' => 1], $this->writes);
	}

	private function row(): ScoreConversion {
		return $this->table->findByFileIdAndEtag(42, 'etag1') ?? $this->fail('no row');
	}

	/** @return array<string, array{string}> */
	public static function others(): array {
		return ['another viewer' => ['poll'], 'cron' => ['cron']];
	}

	/** The other one comes at the worst moment: while this one talks to the sidecar. */
	#[DataProvider('others')]
	public function testWhoeverComesDuringTheSubmissionDoesNotSubmitAgain(string $other): void {
		$this->sidecar->meanwhile = fn () => $this->$other();

		$this->poll();

		$this->assertSame(1, $this->sidecar->submitted);
		$this->assertSame('job-1', $this->row()->getSidecarJob());
	}

	#[DataProvider('others')]
	public function testWhoeverComesDuringTheDownloadDoesNotStoreAgain(string $other): void {
		$this->poll();
		$this->now += 10;
		// The status request passes; the other one comes in the first download.
		$this->sidecar->meanwhile = function () use ($other): void {
			$this->sidecar->meanwhile = fn () => $this->$other();
		};

		$body = $this->poll();

		$this->assertSame('ready', $body['status']);
		$this->assertStoredOnce();
		$this->assertSame(1, $this->sidecar->statusRequests);
	}

	/** The two read the row at the same time, and only then does each act. */
	public function testOfTwoThatReadTheSameRowOnlyOneClaimsIt(): void {
		$this->poll();
		$this->now += 5;
		$a = $this->row();
		$b = $this->row();

		$this->assertTrue($this->conversions()->claim($a));
		$this->assertFalse($this->conversions()->claim($b));
	}

	public function testOfTwoThatFindNoRowOnlyOneCreatesIt(): void {
		$this->assertNotNull($this->conversions()->createPending(42, 'etag1', true));
		$this->assertNull($this->conversions()->createPending(42, 'etag1', true));
	}

	public function testManyViewersAskTheSidecarOncePerPause(): void {
		$this->sidecar->seconds = 60;
		$this->poll();
		$this->now += 5;

		for ($i = 0; $i < 30; $i++) {
			$this->assertSame('processing', $this->poll()['status']);
		}

		$this->assertSame(1, $this->sidecar->statusRequests);
	}

	public function testAViewerFinishesWhatCronSubmitted(): void {
		$this->jobList()->add(ConvertScoreJob::class, ['userId' => 'anna', 'fileId' => 42]);
		$this->cron();
		$this->now += 5;

		$this->assertSame('ready', $this->poll()['status']);
		$this->cron();

		$this->assertSame(1, $this->sidecar->submitted);
		$this->assertStoredOnce();
		$this->assertSame([], $this->jobs);
	}

	// --- The viewer is closed --------------------------------------------------

	public function testCronFinishesWhatAClosedViewerLeftBehind(): void {
		$this->poll();

		$this->now += 300;
		$this->cron();

		$this->assertSame('ready', $this->row()->getStatus());
		$this->assertSame(1, $this->sidecar->submitted);
		$this->assertStoredOnce();
		$this->assertSame([], $this->jobs);
	}

	public function testCronGoesOnWithAHalfFetchedResult(): void {
		$this->sidecar->secondsPerFile = 3;
		$this->poll();
		$this->now += 5;
		$this->poll();
		$this->assertSame('processing', $this->row()->getStatus());

		$this->now += 300;
		$this->cron();

		$this->assertSame('ready', $this->row()->getStatus());
		$this->assertStoredOnce();
	}

	/** The process dies between its claim and the sidecar's answer. */
	public function testARunThatDiedWhileSubmittingIsSubmittedAgain(): void {
		foreach (['poll', 'cron'] as $next) {
			$this->setUp();
			$this->jobs = [];
			$this->conversions()->createPending(42, 'etag1', true);
			$this->conversions()->markProcessing($this->row());
			$this->jobList()->add(ConvertScoreJob::class, ['userId' => 'anna', 'fileId' => 42]);

			$this->$next();
			$this->assertSame(0, $this->sidecar->submitted, "$next must not take a step that is still claimed");
			$this->now += ConversionService::CLAIM_SECONDS;
			$this->$next();

			$this->assertSame(1, $this->sidecar->submitted, $next);
		}
	}

	// --- Long scores ----------------------------------------------------------

	public function testALongScoreIsFetchedOverSeveralRequests(): void {
		$this->sidecar->pages = 30;
		$this->sidecar->secondsPerFile = 1;
		$this->poll();
		$this->now += 5;

		$requests = 0;
		do {
			$before = $this->now;
			$status = $this->poll()['status'];
			$this->assertLessThanOrEqual(6, $this->now - $before, 'one request');
			$this->now += 2;
		} while ($status !== 'ready' && ++$requests < 30);

		$this->assertSame('ready', $status);
		$this->assertSame(30, $this->row()->getPageCount());
		$this->assertCount(34, $this->sidecar->fetched);
		$this->assertCount(34, array_unique($this->sidecar->fetched));
	}

	public function testARunBeyondItsDeadlineEndsAsTimeout(): void {
		$this->sidecar->seconds = 10_000;
		$this->poll();
		$this->now += 301;

		$body = $this->poll();

		$this->assertSame(['error', 'timeout'], [$body['status'], $body['errorCode']]);
	}

	// --- 503 ------------------------------------------------------------------

	public function testABusySidecarIsAskedAgainAfterItsRetryAfter(): void {
		$this->sidecar->refuse = new SidecarBusyException('full', 30);
		$this->assertSame('pending', $this->poll()['status']);

		$this->now += 29;
		$this->assertSame('pending', $this->poll()['status']);
		$this->assertSame(1, $this->sidecar->submitted, 'not before Retry-After');

		$this->sidecar->refuse = null;
		$this->now += 1;
		$this->assertSame('processing', $this->poll()['status']);
		$this->assertSame(2, $this->sidecar->submitted);

		// The retry scheduled for cron finds the work done.
		$this->cron();
		$this->assertSame(2, $this->sidecar->submitted);
	}

	public function testABusySidecarIsRetriedByCronWhenTheViewerIsClosed(): void {
		$this->sidecar->refuse = new SidecarBusyException('full', 30);
		$this->poll();
		$this->sidecar->refuse = null;

		$this->now += 300;
		$this->cron();
		$this->now += 300;
		$this->cron();

		$this->assertSame('ready', $this->row()->getStatus());
		$this->assertSame(2, $this->sidecar->submitted);
	}

	public function testAForeverBusySidecarEndsWithItsOwnCode(): void {
		$this->sidecar->refuse = new SidecarBusyException('full', 30);
		for ($i = 0; $i <= ConvertScoreJob::MAX_BUSY_RETRIES; $i++) {
			$body = $this->poll();
			$this->now += 30;
		}

		$this->assertSame(['error', 'sidecar_busy'], [$body['status'], $body['errorCode']]);
		$this->assertSame(ConvertScoreJob::MAX_BUSY_RETRIES + 1, $this->sidecar->submitted);
	}

	// --- Failures ---------------------------------------------------------------

	private static function outage(): SidecarException {
		return new SidecarException('gone', 0, null, ScoreConversion::ERROR_SIDECAR_UNREACHABLE);
	}

	/** The code is what lets the browser take over (E7). */
	public function testASidecarThatDiesDuringTheConversionHandsOverToTheBrowser(): void {
		$this->poll();
		$this->now += 2;
		$this->sidecar->down = self::outage();

		$this->assertSame('client', $this->poll()['status']);
		$this->assertSame(ScoreConversion::ERROR_SIDECAR_UNREACHABLE, $this->row()->getErrorCode());
	}

	public function testASidecarThatDiesDuringTheDownloadDeliversNothingHalf(): void {
		$this->sidecar->secondsPerFile = 3;
		$this->poll();
		$this->now += 5;
		$this->poll();
		$this->sidecar->down = self::outage();
		$this->now += 2;

		$this->assertSame('client', $this->poll()['status']);
		$this->assertFalse($this->conversions()->isServable($this->row()));
	}

	/** The viewer asks once more right after an error - that must not start a run each time. */
	public function testAFreshFailureIsNotRepeatedByTheNextPolls(): void {
		$this->sidecar->refuse = new SidecarException('no', 0, null, ScoreConversion::ERROR_SIDECAR_REJECTED);
		$this->poll();
		$this->now += 2;
		$this->assertSame('sidecar_rejected', $this->poll()['errorCode']);
		$this->now += 2;
		$this->poll();
		$this->assertSame(1, $this->sidecar->submitted);

		// Opened again later, with the cause gone.
		$this->sidecar->refuse = null;
		$this->now += 60;
		$this->assertSame('error', $this->poll()['status']);
		$this->now += 2;
		$this->assertSame('processing', $this->poll()['status']);
	}

	public function testADeadRunStartsOverAtOnce(): void {
		$this->conversions()->createPending(42, 'etag1');
		$this->now += ConversionService::STALE_AFTER_SECONDS + 1;

		$this->assertSame('stale', $this->poll()['errorCode']);
		$this->now += 2;
		$this->assertSame('processing', $this->poll()['status']);
		$this->assertSame(1, $this->sidecar->submitted);
	}

	// --- Public links -----------------------------------------------------------

	public function testAVisitorsRunIsCountedOnce(): void {
		$this->visitor = true;
		for ($i = 0; $i < 5; $i++) {
			$body = $this->poll();
			$this->now += 2;
		}

		$this->assertSame('ready', $body['status']);
		$this->assertSame(1, $this->consumed);
	}

	public function testAVisitorWithoutAllowanceStartsNothing(): void {
		$this->visitor = true;
		$this->allowance = 0;

		$this->assertSame(ShareConversionQuota::ERROR_CODE, $this->poll()['errorCode']);
		$this->assertSame(0, $this->sidecar->submitted);
	}

	/** Each new attempt at a failing score costs the link one - as when cron ran it. */
	public function testAVisitorsRetriesAreCounted(): void {
		$this->visitor = true;
		$this->allowance = 2;
		$this->sidecar->refuse = new SidecarException('no', 0, null, ScoreConversion::ERROR_SIDECAR_REJECTED);
		for ($i = 0; $i < 10; $i++) {
			$body = $this->poll();
			$this->now += 61;
		}

		$this->assertSame(ShareConversionQuota::ERROR_CODE, $body['errorCode']);
		$this->assertSame(2, $this->sidecar->submitted);
	}

	// --- The local path ---------------------------------------------------------

	public function testTheLocalPathIsLeftToCron(): void {
		$this->backend = ConversionBackend::LOCAL;

		for ($i = 0; $i < 3; $i++) {
			$this->assertSame('pending', $this->poll()['status']);
			$this->now += 60;
		}

		$this->assertSame(0, $this->sidecar->submitted);
		$this->assertSame([], $this->table->rows);
		$this->assertCount(1, $this->listed(ConvertScoreJob::class));
	}

	// --- A finished score whose cached files are gone -----------------------------

	/** Converted once, then the cache folder removed behind the app's back. */
	private function loseTheCache(): void {
		$this->poll();
		$this->now += 5;
		$this->assertSame('ready', $this->poll()['status']);
		$this->files = [];
		$this->writes = [];
		$this->now += 3600;
	}

	public function testAnOpenViewerConvertsAScoreWhoseCacheIsGone(): void {
		$this->loseTheCache();

		$this->assertSame('pending', $this->poll()['status']);
		$this->now += 5;

		$this->assertSame('ready', $this->poll()['status']);
		$this->assertSame(2, $this->sidecar->submitted);
		$this->assertStoredOnce();
		$this->assertSame([], $this->jobs);
	}

	public function testCronConvertsAScoreWhoseCacheIsGone(): void {
		$this->loseTheCache();
		$this->jobList()->add(ConvertScoreJob::class, ['userId' => 'anna', 'fileId' => 42]);

		$this->cron();
		$this->now += 5;
		$this->cron();

		$this->assertSame(2, $this->sidecar->submitted);
		$this->assertStoredOnce();
	}

	// --- An update of the app during a run -----------------------------------------

	public function testAJobQueuedBeforeTheUpdateStillFetchesItsResult(): void {
		$jobId = $this->sidecar->submitConversion(null, 'Probe.mscz');
		$this->conversions()->createPending(42, 'etag1');
		$this->conversions()->markProcessing($this->row());
		$this->jobList()->add(PollConversionJob::class, ['fileId' => 42, 'etag' => 'etag1', 'jobId' => $jobId, 'deadline' => $this->now + 300]);
		$this->now += 5;

		$this->cron();

		$this->assertSame('ready', $this->row()->getStatus());
	}
}

/** The conversions table: rows are copies, as if every request read its own. */
final class ConversionTable extends ScoreConversionMapper {
	/** @var array<int, ScoreConversion> */
	public array $rows = [];

	public function __construct() {
	}

	public function insert(\OCP\AppFramework\Db\Entity $entity): \OCP\AppFramework\Db\Entity {
		if ($this->findByFileIdAndEtag($entity->getFileId(), $entity->getEtag()) !== null) {
			throw new class extends DbException {
				public function getReason(): ?int {
					return self::REASON_UNIQUE_CONSTRAINT_VIOLATION;
				}
			};
		}
		$entity->setId(count($this->rows) + 1);
		$entity->resetUpdatedFields();
		$this->rows[$entity->getId()] = clone $entity;
		return $entity;
	}

	/** Like QBMapper: only the fields this copy changed. */
	public function update(\OCP\AppFramework\Db\Entity $entity): \OCP\AppFramework\Db\Entity {
		foreach (array_keys($entity->getUpdatedFields()) as $field) {
			$this->rows[$entity->getId()]->{'set' . ucfirst($field)}($entity->{'get' . ucfirst($field)}());
		}
		$entity->resetUpdatedFields();
		return $entity;
	}

	public function findByFileIdAndEtag(int $fileId, string $etag): ?ScoreConversion {
		foreach ($this->rows as $row) {
			if ($row->getFileId() === $fileId && $row->getEtag() === $etag) {
				$copy = clone $row;
				$copy->resetUpdatedFields();
				return $copy;
			}
		}
		return null;
	}

	public function findAllByFileId(int $fileId): array {
		return array_values($this->rows);
	}

	/** One statement in the database: compare and set, nothing in between. */
	public function moveNextStep(ScoreConversion $conversion, int $to): bool {
		$row = $this->rows[$conversion->getId()] ?? null;
		if ($row === null || $row->getNextStepAt() !== $conversion->getNextStepAt() || $row->getStatus() !== $conversion->getStatus()) {
			return false;
		}
		$row->setNextStepAt($to);
		return true;
	}
}

/** A sidecar that needs `$seconds` for a score and counts what it is asked. */
final class FakeSidecar extends SidecarClient {
	public int $seconds = 4;
	public int $pages = 2;
	public int $submitted = 0;
	public int $statusRequests = 0;
	/** What one file download takes. */
	public int $secondsPerFile = 0;
	/** @var list<string> */
	public array $fetched = [];
	public ?\Throwable $refuse = null;
	public ?\Throwable $down = null;
	/** Runs inside the next request to the sidecar - another process at that moment. */
	public ?\Closure $meanwhile = null;
	/** @var array<string, int> job id => ready at */
	private array $jobs = [];

	public function __construct(
		private \Closure $now,
		private \Closure $sleep,
	) {
	}

	private function request(): void {
		$meanwhile = $this->meanwhile;
		$this->meanwhile = null;
		$meanwhile?->__invoke();
		if ($this->down !== null) {
			throw $this->down;
		}
	}

	public function submitConversion($mscz, string $filename, string $renderer = ConversionBackend::RENDERER_ENGINE): string {
		$this->submitted++;
		$this->request();
		if ($this->refuse !== null) {
			throw $this->refuse;
		}
		$id = 'job-' . $this->submitted;
		$this->jobs[$id] = ($this->now)() + $this->seconds;
		return $id;
	}

	public function pollStatus(string $jobId): array {
		$this->statusRequests++;
		$this->request();
		if (($this->now)() < $this->jobs[$jobId]) {
			return ['status' => 'processing'];
		}
		$url = static fn (string $name) => "/convert/$jobId/artifact/$name";
		return ['status' => 'ready', 'files' => [
			'pages' => array_map(static fn (int $n) => $url("page-$n"), range(1, $this->pages)),
			'midi' => $url('midi'), 'timingJson' => $url('timing'), 'measuresJson' => $url('measures'), 'metaJson' => $url('meta'),
		]];
	}

	public function fetchFile(string $relativeUrl): string {
		$this->request();
		($this->sleep)($this->secondsPerFile);
		$name = basename($relativeUrl);
		$this->fetched[] = $name;
		return $name === 'meta' ? '{"title":"Probe","measures":8}' : "content of $name";
	}
}
