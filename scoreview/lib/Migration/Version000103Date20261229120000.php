<?php

declare(strict_types=1);

namespace OCA\ScoreView\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * What a run on the sidecar path has to remember between two steps, so that
 * a viewer's status request can take the next one as well as cron
 * (docs/architecture.md, "Konvertierung und Cache"):
 *
 * - `next_step_at`: nobody touches the run before this time (Unix seconds).
 *   Moving it forward is also how a step is claimed - see
 *   ScoreConversionMapper::moveNextStep(). 0: never claimed.
 * - `sidecar_job`, `sidecar_deadline`: the job to ask about, and until when.
 *   Before, only the argument of PollConversionJob knew them.
 * - `fetched_files`: how many artifacts of a finished job are stored already.
 * - `busy_retries`: how often a busy sidecar has turned the score away.
 */
class Version000103Date20261229120000 extends SimpleMigrationStep {

	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('scoreview_conversions')) {
			return null;
		}
		$table = $schema->getTable('scoreview_conversions');
		if ($table->hasColumn('next_step_at')) {
			return null;
		}
		$table->addColumn('next_step_at', Types::BIGINT, ['notnull' => true, 'default' => 0]);
		$table->addColumn('sidecar_job', Types::STRING, ['notnull' => false, 'length' => 255]);
		$table->addColumn('sidecar_deadline', Types::BIGINT, ['notnull' => true, 'default' => 0]);
		$table->addColumn('fetched_files', Types::INTEGER, ['notnull' => true, 'default' => 0]);
		$table->addColumn('busy_retries', Types::INTEGER, ['notnull' => true, 'default' => 0]);

		return $schema;
	}
}
