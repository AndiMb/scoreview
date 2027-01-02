<?php

declare(strict_types=1);

namespace OCA\ScoreView\Tests\Unit\Settings;

use OCA\ScoreView\Settings\Section;
use OCP\IL10N;
use OCP\IURLGenerator;
use PHPUnit\Framework\TestCase;

class SectionTest extends TestCase {
	/**
	 * Nextcloud inverts section icons in the dark theme only, so the file has
	 * to be dark: a white one vanishes in the light theme.
	 */
	public function testIconIsTheDarkVariant(): void {
		$url = $this->createMock(IURLGenerator::class);
		$url->method('imagePath')->willReturnCallback(
			static fn (string $app, string $file): string => $file,
		);

		$icon = (new Section($this->createMock(IL10N::class), $url))->getIcon();

		$this->assertSame('app-dark.svg', $icon);
		$svg = (string)file_get_contents(__DIR__ . '/../../../img/' . $icon);
		$this->assertStringContainsString('fill="#000000"', $svg);
	}
}
