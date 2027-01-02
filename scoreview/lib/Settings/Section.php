<?php

declare(strict_types=1);

namespace OCA\ScoreView\Settings;

use OCA\ScoreView\AppInfo\Application;
use OCP\IL10N;
use OCP\IURLGenerator;
use OCP\Settings\IIconSection;

class Section implements IIconSection {
	public function __construct(
		private IL10N $l,
		private IURLGenerator $url,
	) {
	}

	public function getID(): string {
		return Application::APP_ID;
	}

	public function getName(): string {
		return $this->l->t('ScoreView');
	}

	public function getPriority(): int {
		return 75;
	}

	public function getIcon(): string {
		// Dark on purpose: Nextcloud inverts section icons itself in the dark
		// theme. The white app.svg is for the app menu.
		return $this->url->imagePath(Application::APP_ID, 'app-dark.svg');
	}
}
