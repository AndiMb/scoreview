<?php

declare(strict_types=1);

namespace OCA\ScoreView\Controller;

use OCA\ScoreView\AppInfo\Application;
use OCA\ScoreView\Middleware\Attribute\DirectTokenOrSession;
use OCA\ScoreView\Service\ScoreAudioService;
use OCA\ScoreView\Service\UserFileResolver;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\JSONResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\StreamResponse;
use OCP\Files\NotPermittedException;
use OCP\IL10N;
use OCP\IRequest;
use OCP\Lock\LockedException;

/**
 * Recordings beside a score, for playing them along the notes (E26).
 *
 * Read only. A Direct Editing token reaches the audio files around the score
 * it was issued for, as it reaches the scores there for a setlist (S2); a
 * companion token does not - it stands for one file (S1), and the audio
 * files beside it are others.
 *
 * No access answers 404, like everywhere (UserFileResolver).
 */
class ScoreAudioController extends Controller {
	public function __construct(
		IRequest $request,
		private UserFileResolver $fileResolver,
		private ScoreAudioService $audio,
		private IL10N $l,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	#[NoAdminRequired]
	#[PublicPage]
	#[NoCSRFRequired]
	#[DirectTokenOrSession(companion: null)]
	public function index(int $fileId): JSONResponse {
		$score = $this->fileResolver->resolveUserScore($fileId)[0] ?? null;
		if ($score === null) {
			return $this->notFound();
		}
		$response = new JSONResponse(['files' => $this->audio->beside($score)]);
		$response->cacheFor(0);
		return $response;
	}

	#[NoAdminRequired]
	#[PublicPage]
	#[NoCSRFRequired]
	#[DirectTokenOrSession(companion: null)]
	public function show(int $fileId, int $audioId): Response {
		$score = $this->fileResolver->resolveUserScore($fileId)[0] ?? null;
		$file = $score === null ? null : $this->audio->open($score, $audioId);
		try {
			$handle = $file?->fopen('rb');
		} catch (NotPermittedException|LockedException) {
			$handle = null;
		}
		if ($file === null || !is_resource($handle)) {
			return $this->notFound();
		}
		// Streamed: a WAV of a whole piece does not fit PHP's memory limit.
		// "attachment" because the type comes from the file's name - opened
		// directly it must not become a document on Nextcloud's origin.
		$response = new StreamResponse($handle, Http::STATUS_OK, [
			'Content-Type' => $file->getMimetype(),
			'Content-Length' => (string)$file->getSize(),
			'Content-Disposition' => 'attachment',
			'X-Content-Type-Options' => 'nosniff',
		]);
		// A recording of people: only the browser that asked may keep it,
		// and it asks again whether it may still have it.
		$response->addHeader('Cache-Control', 'private, no-cache');
		$response->setETag($file->getEtag());
		return $response;
	}

	private function notFound(): JSONResponse {
		return new JSONResponse(['error' => $this->l->t('Recording not found.')], Http::STATUS_NOT_FOUND);
	}
}
