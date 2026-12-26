<?php

declare(strict_types=1);

namespace OCA\ScoreView\Service;

use OCP\Files\File;
use OCP\Files\Node;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\Files\Storage\ISharedStorage;

/**
 * The audio files beside a score: recordings the viewer can play along the
 * notes (E26).
 *
 * Only the score's own folder, as with the setlists containing it
 * (SetlistService::containing()): someone who puts the concert recording
 * next to the score means that score, and the mobile page may only reach
 * what lies around the score it was opened with (S2). Nothing is stored -
 * the files stay ordinary files, with Nextcloud's own access rules.
 */
class ScoreAudioService {
	public const MAX_FILES = 100;
	/**
	 * The viewer holds the file and its decoded sound in memory
	 * (src/composables/useAudioFile.js).
	 */
	public const MAX_BYTES = 200 * 1024 * 1024;

	/**
	 * @return list<array{id: int, name: string, etag: string, size: int, tooLarge: bool}> by name
	 */
	public function beside(File $score): array {
		$files = [];
		foreach ($this->siblings($score) as $node) {
			if (self::isPlayable($node)) {
				$files[] = [
					'id' => $node->getId(),
					'name' => $node->getName(),
					'etag' => $node->getEtag(),
					'size' => (int)$node->getSize(),
					'tooLarge' => $node->getSize() > self::MAX_BYTES,
				];
			}
		}
		usort($files, static fn (array $a, array $b) => strnatcasecmp($a['name'], $b['name']));
		return array_slice($files, 0, self::MAX_FILES);
	}

	/**
	 * One of them - null for any other file, even one the person may read:
	 * the route takes the id from the address, and a token for one score
	 * must not become one for every audio file of its owner.
	 */
	public function open(File $score, int $audioId): ?File {
		foreach ($this->siblings($score) as $node) {
			if ($node->getId() === $audioId) {
				return self::isPlayable($node) && $node->getSize() <= self::MAX_BYTES ? $node : null;
			}
		}
		return null;
	}

	/**
	 * @return Node[] what lies in the folder of the score
	 */
	private function siblings(File $score): array {
		try {
			return $score->getParent()->getDirectoryListing();
		} catch (NotFoundException|NotPermittedException) {
			return [];
		}
	}

	private static function isPlayable(Node $node): bool {
		return $node instanceof File
			&& str_starts_with($node->getMimetype(), 'audio/')
			&& $node->isReadable()
			&& self::mayDownload($node);
	}

	/**
	 * "Allow download and sync" taken off a share means the file may be
	 * looked at but not handed out - and playing it here hands it out.
	 */
	private static function mayDownload(Node $node): bool {
		$storage = $node->getStorage();
		if (!$storage->instanceOfStorage(ISharedStorage::class)) {
			return true;
		}
		/** @var ISharedStorage $storage */
		return $storage->getShare()->getAttributes()?->getAttribute('permissions', 'download') !== false;
	}
}
