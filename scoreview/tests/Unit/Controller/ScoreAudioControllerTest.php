<?php

declare(strict_types=1);

namespace OCA\ScoreView\Tests\Unit\Controller;

use OCA\ScoreView\Controller\ScoreAudioController;
use OCA\ScoreView\Middleware\Attribute\DirectTokenOrSession;
use OCA\ScoreView\Service\ScoreAudioService;
use OCA\ScoreView\Service\UserFileResolver;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\StreamResponse;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\IL10N;
use OCP\IRequest;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use ReflectionMethod;

/**
 * The routes of E26: only for someone with an account who may read the
 * score, and never through a companion or a share token (S1, S12).
 */
class ScoreAudioControllerTest extends TestCase {
	use ScoreDoubles;

	private UserFileResolver&MockObject $fileResolver;
	private ScoreAudioService&MockObject $audio;

	protected function setUp(): void {
		$this->fileResolver = $this->resolverDouble();
		$this->audio = $this->createMock(ScoreAudioService::class);
	}

	private function controller(): ScoreAudioController {
		$l = $this->createMock(IL10N::class);
		$l->method('t')->willReturnArgument(0);
		return new ScoreAudioController($this->createMock(IRequest::class), $this->fileResolver, $this->audio, $l);
	}

	public function testListsForAReadableScore(): void {
		$this->fileResolver->method('currentUserId')->willReturn('anna');
		$this->fileResolver->method('resolveOwnNode')->willReturn($this->scoreDouble());
		$this->audio->method('beside')->willReturn([['id' => 7]]);

		$this->assertSame(['files' => [['id' => 7]]], $this->controller()->index(42)->getData());
	}

	public function testNothingWithoutAccountScoreOrFile(): void {
		$this->audio->expects($this->never())->method('beside');
		$this->fileResolver->method('currentUserId')->willReturn('anna');
		$this->fileResolver->method('resolveOwnNode')->willReturn($this->createMock(Folder::class));

		$this->assertSame(Http::STATUS_NOT_FOUND, $this->controller()->index(42)->getStatus());
		$this->assertSame(Http::STATUS_NOT_FOUND, $this->controller()->show(42, 7)->getStatus());
	}

	public function testStreamsPrivatelyAndAsAttachment(): void {
		$this->fileResolver->method('currentUserId')->willReturn('anna');
		$score = $this->scoreDouble();
		$this->fileResolver->method('resolveOwnNode')->willReturn($score);
		$file = $this->createMock(File::class);
		$file->method('getMimetype')->willReturn('audio/mpeg');
		$file->method('getSize')->willReturn(3);
		$file->method('getEtag')->willReturn('abc');
		$file->method('fopen')->willReturn(fopen('php://memory', 'rb'));
		$this->audio->method('open')->with($score, 7)->willReturn($file);

		$response = $this->controller()->show(42, 7);

		$this->assertInstanceOf(StreamResponse::class, $response);
		// getHeaders() needs the server - the header is in the field.
		$headers = (new \ReflectionProperty(Http\Response::class, 'headers'))->getValue($response);
		$this->assertSame('audio/mpeg', $headers['Content-Type']);
		$this->assertSame('attachment', $headers['Content-Disposition']);
		$this->assertSame('private, no-cache', $headers['Cache-Control']);
		$this->assertSame('abc', $response->getETag());
	}

	public function testNoCompanionAndNoShareToken(): void {
		foreach (['index', 'show'] as $method) {
			$attribute = (new ReflectionMethod(ScoreAudioController::class, $method))
				->getAttributes(DirectTokenOrSession::class)[0]->newInstance();
			$this->assertNull($attribute->companion);
			$this->assertNull($attribute->share);
		}
	}
}
