<?php
defined('BASEPATH') OR exit('No direct script access allowed');
require_once __DIR__.'/Ppms_values.php';

/** Atomic downstream invalidation with explicit, operator-controlled work budgets. */
class Ppms_trace_retirement_service
{
    private $store;
    private $trace;
    public function __construct()
    {
        $ci =& get_instance();
        $ci->load->library('ppms_trace_service');
        $this->store = $ci->ppms_store;
        $this->trace = $ci->ppms_trace_service;
    }
    public function retire($actor, $record, $newRevisionId, $reason, $context)
    {
        // Invalidation and the originating revision must commit together. A
        // background partial walk would leave descendants eligible for reuse.
        // Overflow throws through the caller's transaction/savepoint, preserving
        // every prior revision, output, link and event unchanged.
        $limits = array('records' => $this->limit('RECORDS', 250, 5000), 'outputs' => $this->limit('OUTPUTS', 2000, 20000),
            'links' => $this->limit('LINKS', 5000, 50000), 'bytes' => $this->limit('BYTES', 16777216, 268435456),
            'milliseconds' => $this->limit('MILLISECONDS', 10000, 60000));
        $outputCount = 0; $linkCount = 0; $bytes = 0; $started = hrtime(TRUE);
        $timeBudget = function () use ($started, $limits) {
            $this->check('milliseconds', (int) ((hrtime(TRUE) - $started) / 1000000), $limits['milliseconds']);
        };
        $queue = array($record);
        $scheduled = array($record['id'] => TRUE);
        $visited = array();
        $rootHadOutputs = FALSE;
        while ($queue) {
            $timeBudget();
            $current = array_shift($queue);
            if (isset($visited[$current['id']])) { continue; }
            $visited[$current['id']] = TRUE;
            // Every form's feed sequence is allocated while holding its form lock.
            // InnoDB deadlocks from competing dependency traversals are retried.
            $this->store->lockForm($current['ppmFormId']);
            $outputs = $this->store->rows('SELECT * FROM PpmTraceOutput WHERE recordId=? AND status IN (\'PUBLISHED\',\'LINKED_DOWNSTREAM\') ORDER BY id LIMIT ? FOR UPDATE',
                array($current['id'], $limits['outputs'] - $outputCount + 1));
            $outputCount += count($outputs); $this->check('outputs', $outputCount, $limits['outputs']); $timeBudget();
            if ($current['id'] === $record['id']) { $rootHadOutputs = (bool) $outputs; }
            $affected = array();
            foreach ($outputs as $output) {
                $this->store->execute('UPDATE PpmTraceOutput SET status=\'SUPERSEDED\' WHERE id=?', array($output['id']));
                $output['status'] = 'SUPERSEDED';
                $view = $this->trace->outputView($output);
                $bytes += strlen(Ppms_values::json($view)); $this->check('bytes', $bytes, $limits['bytes']);
                $this->store->event($current['ppmFormId'], 'TRACE_OUTPUT_RETIRED', $view, $current['id'], $output['revisionId'], $output['outputKey']);
                // Locking reads see links committed by a transaction we waited for.
                $links = $this->store->rows('SELECT l.id,r.id AS recordId,a.ppmFormId FROM PpmTraceLink l JOIN PpmRecordRevision v ON v.id=l.downstreamRevisionId
                    JOIN PpmRecord r ON r.id=v.recordId JOIN AreaPpmAssignment a ON a.id=r.areaPpmAssignmentId
                    WHERE l.sourceTraceOutputId=? AND l.isActive=1 AND r.archivedAt IS NULL
                    AND (r.currentRevisionNo=v.revisionNo OR EXISTS (SELECT 1 FROM PpmTraceOutput live WHERE live.revisionId=v.id AND live.status IN (\'PUBLISHED\',\'LINKED_DOWNSTREAM\')))
                    ORDER BY l.id LIMIT ? FOR UPDATE', array($output['id'], $limits['links'] - $linkCount + 1));
                $linkCount += count($links); $this->check('links', $linkCount, $limits['links']); $timeBudget();
                foreach ($links as $link) {
                    $affected[] = $link['id'];
                    if (!isset($scheduled[$link['recordId']])) {
                        $this->check('records', count($scheduled) + 1, $limits['records']);
                        $scheduled[$link['recordId']] = TRUE;
                        $queue[] = array('id' => $link['recordId'], 'ppmFormId' => $link['ppmFormId']);
                    }
                }
            }
            if ($affected) {
                $id = Ppms_values::id();
                $this->store->insert('TraceRevalidation', array('id' => $id, 'triggerRevisionId' => $newRevisionId, 'reason' => $reason));
                foreach (array_unique($affected) as $link) { $this->store->insert('TraceRevalidationItem', array('id' => Ppms_values::id(), 'revalidationId' => $id, 'traceLinkId' => $link)); }
                $this->store->audit($actor, 'REVALIDATION_CREATED', 'TraceRevalidation', $id, array('affectedLinks' => count($affected), 'reason' => $reason), $context);
            }
            if ($current['id'] !== $record['id']) {
                // Dependency propagation is an internal write: the source author
                // need not have read access to every downstream form. The feed
                // is still read only through each recipient form's access rules.
                $ci =& get_instance();
                $ci->load->library('ppms_record_service');
                $snapshot = $ci->ppms_record_service->projection($actor, $current['id'], FALSE);
                $bytes += strlen(Ppms_values::json($snapshot)); $this->check('bytes', $bytes, $limits['bytes']);
                $this->store->event($current['ppmFormId'], 'RECORD_REVISION', $snapshot, $current['id'], $snapshot['revision']['id']);
            }
            $timeBudget();
        }
        return $rootHadOutputs;
    }
    private function limit($key, $default, $maximum)
    {
        $value = (string) ppms_config('TRACE_RETIRE_MAX_'.$key, $default);
        if (!ctype_digit($value) || (float) $value < 1 || (float) $value > $maximum) {
            throw new Ppms_problem('INVALID_TRACE_LIMIT_CONFIGURATION', 503, array('setting' => 'TRACE_RETIRE_MAX_'.$key));
        }
        return (int) $value;
    }
    private function check($resource, $processed, $limit)
    {
        if ($processed > $limit) {
            throw new Ppms_problem('TRACE_PROPAGATION_LIMIT_EXCEEDED', 422,
                array('resource' => $resource, 'limit' => $limit, 'processed' => $processed,
                    'action' => 'An administrator must review graph size and server capacity before raising the limit. Retry the preserved edit with a new reviewed mutation.'));
        }
    }
}
