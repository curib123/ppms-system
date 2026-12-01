-- Additive read/trace traversal indexes; replay safely after interrupted DDL.
-- Canonical schema/seed and prior migration checksums remain unchanged.
SET @ppms_read_upgrade = (SELECT IF(COUNT(*)=0,
    'CREATE INDEX idx_record_assignment_recent ON PpmRecord (areaPpmAssignmentId,archivedAt,updatedAt DESC,id)', 'SELECT 1')
    FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND table_name='PpmRecord' AND index_name='idx_record_assignment_recent');
PREPARE ppms_read_statement FROM @ppms_read_upgrade;
EXECUTE ppms_read_statement;
DEALLOCATE PREPARE ppms_read_statement;

SET @ppms_read_upgrade = (SELECT IF(COUNT(*)=0,
    'CREATE INDEX idx_personnel_form_page ON PersonnelPpmAssignment (ppmFormId,isActive,userId)', 'SELECT 1')
    FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND table_name='PersonnelPpmAssignment' AND index_name='idx_personnel_form_page');
PREPARE ppms_read_statement FROM @ppms_read_upgrade;
EXECUTE ppms_read_statement;
DEALLOCATE PREPARE ppms_read_statement;

SET @ppms_read_upgrade = (SELECT IF(COUNT(*)=0,
    'CREATE INDEX idx_trace_record_status ON PpmTraceOutput (recordId,status,id)', 'SELECT 1')
    FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND table_name='PpmTraceOutput' AND index_name='idx_trace_record_status');
PREPARE ppms_read_statement FROM @ppms_read_upgrade;
EXECUTE ppms_read_statement;
DEALLOCATE PREPARE ppms_read_statement;

SET @ppms_read_upgrade = (SELECT IF(COUNT(*)=0,
    'CREATE INDEX idx_trace_source_active ON PpmTraceLink (sourceTraceOutputId,isActive,id)', 'SELECT 1')
    FROM information_schema.statistics WHERE table_schema=DATABASE()
    AND table_name='PpmTraceLink' AND index_name='idx_trace_source_active');
PREPARE ppms_read_statement FROM @ppms_read_upgrade;
EXECUTE ppms_read_statement;
DEALLOCATE PREPARE ppms_read_statement;

