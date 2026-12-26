<?php

declare(strict_types=1);

namespace OCA\ScoreView\Controller;

/**
 * An uploaded body with an upper bound: first the declared length, then the
 * body as read, both against the same limit. The declaration alone is not
 * enough (it can be missing or lie), but in the honest case it saves reading
 * a hundred megabytes only to refuse them.
 *
 * The using controller has its RequestBodyReader in `$body`.
 */
trait ReadsUpload {
	/**
	 * @return ?resource a stream, not a string (see RequestBodyReader); null if the body is too large
	 */
	private function readUpload(int $maxBytes) {
		$declared = $this->request->getHeader('Content-Length');
		if ($declared !== '' && (int)$declared > $maxBytes) {
			return null;
		}
		return $this->body->readToStream($maxBytes);
	}
}
