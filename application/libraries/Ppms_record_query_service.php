<?php
defined('BASEPATH') OR exit('No direct script access allowed');
require_once __DIR__.'/Ppms_values.php';

/** Read projections, bounded paging and indexed search without mutation concerns. */
class Ppms_record_query_service
{
    private $store;
    private $auth;
    private $devices;
    private $records;
    public function __construct()
    {
        $ci =& get_instance();
        $ci->load->library(array('ppms_auth_service', 'ppms_device_service', 'ppms_record_service'));
        $this->store = $ci->ppms_store;
        $this->auth = $ci->ppms_auth_service;
        $this->devices = $ci->ppms_device_service;
        $this->records = $ci->ppms_record_service;
    }
    public function listing($actor, $query)
    {
        $requested = $query['ppmFormId'] ?? $query['formId'] ?? NULL;
        if ($requested) { $this->auth->access($actor, $requested); $forms = array($requested); }
        else { $forms = $this->auth->visibleFormIds($actor); }
        $page = max(1, min(1000000, (int) ($query['page'] ?? 1)));
        $limit = max(1, min(100, (int) ($query['limit'] ?? 25)));
        $cursorMode = ($query['paging'] ?? '') === 'cursor' || isset($query['cursor']);
        $offset = $cursorMode ? 0 : (isset($query['offset']) ? (int) $query['offset'] : ($page - 1) * $limit);
        if ($offset < 0 || $offset > 100000000 || (!$cursorMode && isset($query['offset']) && (string) $offset !== (string) $query['offset'])) {
            throw new Ppms_problem('INVALID_RECORD_OFFSET');
        }
        $summary = ($query['summary'] ?? 'true') !== 'false';
        $budget = max(16384, min(4194304, (int) ($query['maxBytes'] ?? 1048576)));
        $text = trim((string) ($query['q'] ?? ''));
        $searchMode = $query['searchMode'] ?? 'contains';
        if (mb_strlen($text) > 191 || !in_array($searchMode, array('contains', 'prefix', 'exact'), TRUE)) { throw new Ppms_problem('INVALID_SEARCH'); }
        $empty = array('items' => array(), 'page' => $page, 'limit' => $limit, 'total' => 0, 'summary' => $summary,
            'hasMore' => FALSE, 'nextOffset' => NULL, 'nextCursor' => NULL, 'paging' => $cursorMode ? 'cursor' : 'offset', 'byteLimit' => $budget);
        if (!$forms) { return $empty; }
        $where = ' FROM PpmRecord r JOIN AreaPpmAssignment a ON a.id=r.areaPpmAssignmentId LEFT JOIN ReviewReference w ON w.recordId=r.id WHERE a.ppmFormId IN ('.implode(',', array_fill(0, count($forms), '?')).')';
        $args = $forms;
        if (($query['includeDeleted'] ?? '') !== 'true') { $where .= ' AND r.archivedAt IS NULL'; }
        if ($text !== '') {
            $clauses = array();
            foreach (array('r.id', 'r.recordCode', 'r.batchNo', 'r.lotNo') as $column) {
                if ($searchMode === 'exact') { $clauses[] = $column.'=?'; $args[] = $text; }
                elseif ($searchMode === 'prefix') {
                    // Explicit escape syntax avoids SQL mode-dependent backslashes.
                    $clauses[] = $column." LIKE ? ESCAPE '!'";
                    $args[] = str_replace(array('!', '%', '_'), array('!!', '!%', '!_'), $text).'%';
                } else { $clauses[] = 'LOCATE(?,'.$column.')>0'; $args[] = $text; }
            }
            $where .= ' AND ('.implode(' OR ', $clauses).')';
        }
        if (!empty($query['status'])) { $where .= ' AND r.status=?'; $args[] = Ppms_values::text($query, 'status'); }
        if (!empty($query['reviewStatus'])) { $where .= " AND COALESCE(w.status,'PENDING_REVIEW')=?"; $args[] = Ppms_values::text($query, 'reviewStatus'); }
        foreach (array('from' => '>=', 'to' => '<=') as $key => $operator) {
            if (!empty($query[$key])) { $where .= ' AND r.productionDate'.$operator.'?'; $args[] = Ppms_values::date($query[$key]).($key === 'to' ? ' 23:59:59.999' : ' 00:00:00'); }
        }
        // A cursor cannot be replayed for a different actor, permission scope,
        // search/filter or representation. Every page still checks current access.
        $scope = Ppms_values::hash(array('where' => $where, 'args' => $args, 'summary' => $summary));
        $total = !$cursorMode || ($query['includeTotal'] ?? '') === 'true'
            ? (int) $this->store->row('SELECT COUNT(*) AS n'.$where, $args)['n'] : NULL;
        if (isset($query['cursor'])) {
            $cursor = $this->devices->verify($query['cursor'], 'records');
            if (($cursor['userId'] ?? NULL) !== $actor['id'] || ($cursor['scope'] ?? NULL) !== $scope) {
                throw new Ppms_problem('RECORD_CURSOR_MISMATCH', 409);
            }
            $where .= ' AND (r.updatedAt<? OR (r.updatedAt=? AND r.id>?))';
            $args = array_merge($args, array($cursor['updatedAt'], $cursor['updatedAt'], $cursor['id']));
        }
        $size = $summary ? '' : ',(SELECT OCTET_LENGTH(v.dataJson) FROM PpmRecordRevision v WHERE v.recordId=r.id AND v.revisionNo=r.currentRevisionNo) AS dataBytes';
        $rows = $this->store->rows('SELECT r.*,a.ppmFormId'.$size.$where.' ORDER BY r.updatedAt DESC,r.id LIMIT ? OFFSET ?', array_merge($args, array($limit + 1, $offset)));
        $more = count($rows) > $limit;
        if ($more) { array_pop($rows); }
        $summaries = $summary ? $this->summaries($rows) : array();
        $items = array(); $bytes = 0; $last = NULL;
        foreach ($rows as $row) {
            if (!$summary && (int) $row['dataBytes'] > 4194304) { throw new Ppms_problem('RECORD_ITEM_TOO_LARGE', 413); }
            if (!$summary && $items && $bytes + (int) $row['dataBytes'] > $budget) { $more = TRUE; break; }
            // Access was evaluated once for the entire query scope, not once per row.
            $item = $summary ? $summaries[$row['id']] : $this->records->projection($actor, $row['id'], FALSE);
            $itemBytes = strlen(Ppms_values::json($item));
            if ($itemBytes > 4194304) { throw new Ppms_problem('RECORD_ITEM_TOO_LARGE', 413); }
            if ($items && $bytes + $itemBytes > $budget) { $more = TRUE; break; }
            $items[] = $item; $bytes += $itemBytes; $last = $row;
        }
        $next = NULL;
        if ($more && $last) {
            $next = $this->devices->sign(array('kind' => 'records', 'userId' => $actor['id'], 'scope' => $scope,
                'updatedAt' => $last['updatedAt'], 'id' => $last['id'], 'expiresAt' => time() + 3600));
        }
        return array('items' => $items, 'page' => $page, 'limit' => $limit, 'total' => $total, 'summary' => $summary,
            'hasMore' => $more, 'nextOffset' => !$cursorMode && $more ? $offset + count($items) : NULL,
            'nextCursor' => $next, 'paging' => $cursorMode ? 'cursor' : 'offset', 'byteLimit' => $budget);
    }
    private function summaries($records)
    {
        if (!$records) { return array(); }
        $ids = array_column($records, 'id');
        $marks = implode(',', array_fill(0, count($ids), '?'));
        $revisions = array_column($this->store->rows('SELECT v.id,v.recordId,v.revisionNo,v.status,v.dataHash,v.isTraceCritical,v.createdAt,v.submittedAt,v.correctionReason
            FROM PpmRecordRevision v JOIN PpmRecord r ON r.id=v.recordId AND r.currentRevisionNo=v.revisionNo WHERE r.id IN ('.$marks.')', $ids), NULL, 'recordId');
        $reviews = array_column($this->store->rows('SELECT * FROM ReviewReference WHERE recordId IN ('.$marks.')', $ids), NULL, 'recordId');
        $conflicts = array_column($this->store->rows("SELECT recordId,COUNT(*) AS n FROM SyncConflict WHERE status='OPEN' AND recordId IN (".$marks.') GROUP BY recordId', $ids), 'n', 'recordId');
        $impacts = array_column($this->store->rows("SELECT v.recordId,COUNT(*) AS n FROM TraceRevalidationItem i JOIN PpmTraceLink l ON l.id=i.traceLinkId
            JOIN PpmRecordRevision v ON v.id=l.downstreamRevisionId WHERE i.status<>'RESOLVED' AND v.recordId IN (".$marks.') GROUP BY v.recordId', $ids), 'n', 'recordId');
        $accountIds = array_values(array_unique(array_filter(array_merge(array_column($reviews, 'reviewerUserId'), array_column($reviews, 'updatedBy')))));
        $accounts = $accountIds ? array_column($this->store->rows('SELECT id,username,displayName,role FROM User WHERE id IN ('.implode(',', array_fill(0, count($accountIds), '?')).')', $accountIds), NULL, 'id') : array();
        $result = array();
        foreach ($records as $record) {
            $id = $record['id'];
            $result[$id] = array('record' => $record, 'revision' => $revisions[$id] ?? NULL, 'reviewReference' => $this->records->reviewView($record, $reviews[$id] ?? NULL, $accounts),
                'openConflictCount' => (int) ($conflicts[$id] ?? 0), 'pendingRevalidationCount' => (int) ($impacts[$id] ?? 0),
                'deleted' => $record['archivedAt'] !== NULL, 'summary' => TRUE);
        }
        return $result;
    }
}
