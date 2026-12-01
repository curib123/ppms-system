<?php
defined('BASEPATH') OR exit('No direct script access allowed');
require_once __DIR__.'/Ppms_values.php';

/** Bounded exact-revision trace overview and cursor-paged adjacent branches. */
class Ppms_trace_graph_service
{
    private $store;
    private $auth;
    private $devices;
    public function __construct()
    {
        $ci =& get_instance();
        $ci->load->library(array('ppms_auth_service', 'ppms_device_service'));
        $this->store = $ci->ppms_store;
        $this->auth = $ci->ppms_auth_service;
        $this->devices = $ci->ppms_device_service;
    }
    public function tree($actor, $outputId, $query = array())
    {
        $mode = $query['mode'] ?? 'overview';
        if (!in_array($mode, array('overview', 'neighbors'), TRUE)) { throw new Ppms_problem('INVALID_TRACE_GRAPH_MODE'); }
        $max = max(1, min(250, (int) ($query['maxNodes'] ?? 100)));
        $forms = array_flip($this->auth->visibleFormIds($actor));
        $root = $this->graphOutput($outputId);
        if (!$root || !isset($forms[$root['ppmFormId']])) { throw new Ppms_problem('TRACE_OUTPUT_NOT_FOUND', 404); }
        if ($mode === 'neighbors') { return $this->neighbors($actor, $root, $forms, $query); }
        $nodes = array($outputId => $root);
        $edges = array();
        $queue = array($outputId);
        $seen = array();
        $truncated = FALSE;
        $expandable = array();
        while ($queue) {
            $id = array_shift($queue);
            if (isset($seen[$id])) { continue; }
            $seen[$id] = TRUE;
            $node = $nodes[$id];
            $neighbors = array();
            $upstreamRows = $this->store->rows('SELECT o.id,o.recordId,o.revisionId,o.outputKey,o.outputCode,o.status,o.sourcePath,
                v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title,l.downstreamInputKey
                FROM PpmTraceLink l JOIN PpmTraceOutput o ON o.id=l.sourceTraceOutputId JOIN PpmRecordRevision v ON v.id=o.revisionId
                JOIN PpmRecord r ON r.id=o.recordId JOIN PpmTemplateVersion t ON t.id=r.templateVersionId JOIN PpmForm f ON f.id=t.ppmFormId
                WHERE l.downstreamRevisionId=? ORDER BY l.id LIMIT ?', array($node['revisionId'], $max + 1));
            if (count($upstreamRows) > $max) { $truncated = TRUE; $expandable[$id] = TRUE; }
            foreach ($upstreamRows as $upstream) {
                $path = $upstream['downstreamInputKey']; unset($upstream['downstreamInputKey']); $upstream['type'] = 'output';
                $neighbors[] = array($upstream, $upstream['id'], $id, $path);
            }
            if ($node['type'] === 'output') {
                $children = $this->store->rows('SELECT o.id,o.outputKey,o.outputCode,o.status,o.sourcePath,
                    v.id AS revisionId,v.recordId,v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title,l.downstreamInputKey
                    FROM PpmTraceLink l JOIN PpmRecordRevision v ON v.id=l.downstreamRevisionId JOIN PpmRecord r ON r.id=v.recordId
                    JOIN PpmTemplateVersion t ON t.id=r.templateVersionId JOIN PpmForm f ON f.id=t.ppmFormId
                    LEFT JOIN PpmTraceOutput o ON o.revisionId=v.id WHERE l.sourceTraceOutputId=? ORDER BY v.createdAt,v.id,o.id LIMIT ?', array($id, $max + 1));
                if (count($children) > $max) { $truncated = TRUE; $expandable[$id] = TRUE; }
                foreach ($children as $child) {
                    $path = $child['downstreamInputKey']; unset($child['downstreamInputKey']);
                    $child['type'] = $child['id'] ? 'output' : 'revision';
                    if (!$child['id']) { $child['id'] = 'revision:'.$child['revisionId']; $child['status'] = $child['archivedAt'] ? 'DELETED' : 'RECORDED'; }
                    $neighbors[] = array($child, $id, $child['id'], $path);
                }
            }
            foreach ($neighbors as $neighbor) {
                list($other, $from, $to, $path) = $neighbor;
                if (!$other || !isset($forms[$other['ppmFormId']])) { continue; }
                if (!isset($nodes[$other['id']])) {
                    if (count($nodes) >= $max) { $truncated = TRUE; $expandable[$id] = TRUE; continue; }
                    $nodes[$other['id']] = $other;
                    $queue[] = $other['id'];
                }
                $key = $from.'|'.$to.'|'.$path;
                if (count($edges) >= $max * 8 && !isset($edges[$key])) { $truncated = TRUE; $expandable[$id] = TRUE; continue; }
                $edges[$key] = array('source' => $from, 'target' => $to, 'inputPath' => $path);
            }
        }
        return array('root' => $outputId, 'nodes' => array_values($nodes), 'edges' => array_values($edges), 'truncated' => $truncated,
            'maxNodes' => $max, 'mode' => 'overview', 'expandableRoots' => array_keys($expandable));
    }
    private function neighbors($actor, $root, $forms, $query)
    {
        $direction = $query['direction'] ?? 'downstream';
        if (!in_array($direction, array('upstream', 'downstream'), TRUE)) { throw new Ppms_problem('INVALID_TRACE_DIRECTION'); }
        $limit = max(1, min(100, (int) ($query['limit'] ?? 50)));
        $scope = Ppms_values::hash(array_keys($forms));
        $afterLink = ''; $afterOutput = '';
        if (isset($query['cursor'])) {
            $claims = $this->devices->verify($query['cursor'], 'tracegraph');
            foreach (array('userId' => $actor['id'], 'root' => $root['id'], 'direction' => $direction, 'scope' => $scope) as $key => $value) {
                if (($claims[$key] ?? NULL) !== $value) { throw new Ppms_problem('TRACE_CURSOR_MISMATCH', 409); }
            }
            $afterLink = $claims['afterLink']; $afterOutput = $claims['afterOutput'];
        }
        $marks = implode(',', array_fill(0, count($forms), '?'));
        if ($direction === 'upstream') {
            $rows = $this->store->rows('SELECT l.id AS linkId,l.downstreamInputKey,o.id,o.recordId,o.revisionId,o.outputKey,o.outputCode,o.status,o.sourcePath,
                v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title FROM PpmTraceLink l
                JOIN PpmTraceOutput o ON o.id=l.sourceTraceOutputId JOIN PpmRecordRevision v ON v.id=o.revisionId
                JOIN PpmRecord r ON r.id=o.recordId JOIN PpmTemplateVersion t ON t.id=r.templateVersionId JOIN PpmForm f ON f.id=t.ppmFormId
                WHERE l.downstreamRevisionId=? AND l.id>? AND t.ppmFormId IN ('.$marks.') ORDER BY l.id LIMIT ?',
                array_merge(array($root['revisionId'], $afterLink), array_keys($forms), array($limit + 1)));
        } elseif ($root['type'] === 'output') {
            $rows = $this->store->rows("SELECT l.id AS linkId,l.downstreamInputKey,o.id,o.outputKey,o.outputCode,o.status,o.sourcePath,
                v.id AS revisionId,v.recordId,v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title FROM PpmTraceLink l
                JOIN PpmRecordRevision v ON v.id=l.downstreamRevisionId JOIN PpmRecord r ON r.id=v.recordId
                JOIN PpmTemplateVersion t ON t.id=r.templateVersionId JOIN PpmForm f ON f.id=t.ppmFormId LEFT JOIN PpmTraceOutput o ON o.revisionId=v.id
                WHERE l.sourceTraceOutputId=? AND (l.id>? OR (l.id=? AND COALESCE(o.id,'')>?)) AND t.ppmFormId IN (".$marks.")
                ORDER BY l.id,COALESCE(o.id,'') LIMIT ?", array_merge(array($root['id'], $afterLink, $afterLink, $afterOutput), array_keys($forms), array($limit + 1)));
        } else { $rows = array(); }
        $more = count($rows) > $limit;
        if ($more) { array_pop($rows); }
        $nodes = array($root['id'] => $root); $edges = array(); $next = NULL;
        foreach ($rows as $row) {
            $afterLink = $row['linkId']; $afterOutput = $row['id'] ?? '';
            $path = $row['downstreamInputKey']; unset($row['linkId'], $row['downstreamInputKey']);
            $row['type'] = $row['id'] ? 'output' : 'revision';
            if (!$row['id']) { $row['id'] = 'revision:'.$row['revisionId']; $row['status'] = $row['archivedAt'] ? 'DELETED' : 'RECORDED'; }
            $nodes[$row['id']] = $row;
            $from = $direction === 'upstream' ? $row['id'] : $root['id'];
            $to = $direction === 'upstream' ? $root['id'] : $row['id'];
            $edges[$from.'|'.$to.'|'.$path] = array('source' => $from, 'target' => $to, 'inputPath' => $path);
        }
        if ($more) {
            $next = $this->devices->sign(array('kind' => 'tracegraph', 'userId' => $actor['id'], 'root' => $root['id'], 'direction' => $direction,
                'scope' => $scope, 'afterLink' => $afterLink, 'afterOutput' => $afterOutput, 'expiresAt' => time() + 3600));
        }
        return array('root' => $root['id'], 'nodes' => array_values($nodes), 'edges' => array_values($edges), 'truncated' => $more,
            'maxNodes' => $limit + 1, 'mode' => 'neighbors', 'direction' => $direction, 'hasMore' => $more,
            'nextCursor' => $next, 'expandableRoots' => array_keys($nodes));
    }
    private function graphOutput($id)
    {
        if (strpos($id, 'revision:') === 0) {
            $row = $this->store->row('SELECT v.id AS revisionId,v.recordId,v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title
                FROM PpmRecordRevision v JOIN PpmRecord r ON r.id=v.recordId JOIN PpmTemplateVersion t ON t.id=r.templateVersionId
                JOIN PpmForm f ON f.id=t.ppmFormId WHERE v.id=?', array(substr($id, 9)));
            return $row ? $row + array('id' => $id, 'type' => 'revision', 'status' => $row['archivedAt'] ? 'DELETED' : 'RECORDED') : NULL;
        }
        $row = $this->store->row('SELECT o.id,o.recordId,o.revisionId,o.outputKey,o.outputCode,o.status,o.sourcePath,v.revisionNo,r.recordCode,r.archivedAt,t.ppmFormId,f.ppmCode,f.title
            FROM PpmTraceOutput o JOIN PpmRecordRevision v ON v.id=o.revisionId JOIN PpmRecord r ON r.id=o.recordId
            JOIN PpmTemplateVersion t ON t.id=r.templateVersionId JOIN PpmForm f ON f.id=t.ppmFormId WHERE o.id=?', array($id));
        return $row ? $row + array('type' => 'output') : NULL;
    }
}
