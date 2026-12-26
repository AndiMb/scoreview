<?php

declare(strict_types=1);

namespace OCA\ScoreView\Tests\Unit\Service;

use OCA\ScoreView\Service\ScoreAudioService;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\Storage\ISharedStorage;
use OCP\Files\Storage\IStorage;
use OCP\Share\IAttributes;
use OCP\Share\IShare;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

/**
 * The audio files beside a score (E26): only audio, only from the score's
 * own folder, and never a file its owner has not released for download.
 */
class ScoreAudioServiceTest extends TestCase {
	/**
	 * @return File&MockObject
	 */
	private function file(int $id, string $name, string $mime = 'audio/mpeg', int $size = 1000, ?bool $download = null, bool $readable = true): File {
		$file = $this->createMock(File::class);
		$file->method('getId')->willReturn($id);
		$file->method('getName')->willReturn($name);
		$file->method('getMimetype')->willReturn($mime);
		$file->method('getEtag')->willReturn('e' . $id);
		$file->method('getSize')->willReturn($size);
		$file->method('isReadable')->willReturn($readable);
		if ($download === null) {
			$storage = $this->createMock(IStorage::class);
			$storage->method('instanceOfStorage')->willReturn(false);
		} else {
			$attributes = $this->createMock(IAttributes::class);
			$attributes->method('getAttribute')->with('permissions', 'download')->willReturn($download);
			$share = $this->createMock(IShare::class);
			$share->method('getAttributes')->willReturn($attributes);
			$storage = $this->createMock(ISharedStorage::class);
			$storage->method('instanceOfStorage')->willReturn(true);
			$storage->method('getShare')->willReturn($share);
		}
		$file->method('getStorage')->willReturn($storage);
		return $file;
	}

	private function scoreWith(array $children): File {
		$folder = $this->createMock(Folder::class);
		$folder->method('getDirectoryListing')->willReturn($children);
		$score = $this->createMock(File::class);
		$score->method('getParent')->willReturn($folder);
		return $score;
	}

	public function testListsOnlyPlayableAudioByName(): void {
		$score = $this->scoreWith([
			$this->file(1, 'Probe 10.mp3'),
			$this->file(2, 'Probe 2.wav', 'audio/wav', ScoreAudioService::MAX_BYTES + 1),
			$this->file(3, 'cover.jpg', 'image/jpeg'),
			$this->file(4, 'locked.mp3', readable: false),
			$this->file(5, 'view only.mp3', download: false),
			$this->file(6, 'shared.mp3', download: true),
			$this->createMock(Folder::class),
		]);

		$files = (new ScoreAudioService())->beside($score);

		$this->assertSame([2, 1, 6], array_column($files, 'id'));
		$this->assertSame([true, false, false], array_column($files, 'tooLarge'));
		$this->assertSame(['id' => 1, 'name' => 'Probe 10.mp3', 'etag' => 'e1', 'size' => 1000, 'tooLarge' => false], $files[1]);
	}

	public function testOpensOnlyWhatItLists(): void {
		$score = $this->scoreWith([
			$this->file(1, 'a.mp3'),
			$this->file(2, 'big.wav', 'audio/wav', ScoreAudioService::MAX_BYTES + 1),
			$this->file(3, 'notes.txt', 'text/plain'),
			$this->file(5, 'view only.mp3', download: false),
		]);
		$service = new ScoreAudioService();

		$this->assertSame(1, $service->open($score, 1)?->getId());
		foreach ([2, 3, 5, 99] as $id) {
			$this->assertNull($service->open($score, $id), (string)$id);
		}
	}
}
