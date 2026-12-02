import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

import { ApiClient } from '../../../src/api-client'
import { isWriteStatement, validateSql, executeQuery, executeQueryWithTunnel, registerDbQueryTool } from '../../../src/mcp/tools/db-query'
import { openSshTunnel } from '../../../src/mcp/tools/db-tunnel'
import { openSsmTunnel } from '../../../src/mcp/tools/db-ssm-tunnel'

jest.mock('../../../src/api-client')
jest.mock('../../../src/logger')
jest.mock('../../../src/mcp/tools/db-tunnel', () => ({
  openSshTunnel: jest.fn(),
}))
jest.mock('../../../src/mcp/tools/db-ssm-tunnel', () => ({
  openSsmTunnel: jest.fn(),
}))
jest.mock('mysql2/promise', () => ({
  createConnection: jest.fn(),
}))
jest.mock('pg', () => ({
  Client: jest.fn(),
}))

const mockOpenSshTunnel = openSshTunnel as jest.MockedFunction<typeof openSshTunnel>
const mockOpenSsmTunnel = openSsmTunnel as jest.MockedFunction<typeof openSsmTunnel>

describe('db-query tool', () => {
  describe('isWriteStatement', () => {
    it.each([
      ['/* c */ UPDATE users SET id = 1', true],
      ['-- c\nDELETE FROM users', true],
      ['# c\n /* c */ insert into users values (1)', true],
      ['  insert into users values (1)', true],
      [' ( ( UPDATE users SET id = 1))', true],
      ['/* c */ ( -- c\n DELETE FROM users)', true],
      ['with x as (select 1) select * from x', false],
      ["SELECT 'update'", false],
      ['SELECT * FROM users FOR UPDATE', false],
      ['INSERTED', false],
      ['', false],
      ['/* unterminated', false],
    ])('classifies %s as %s', (sql, expected) => {
      expect(isWriteStatement(sql)).toBe(expected)
    })
  })

  describe('validateSql', () => {
    it.each(['SELECT $a$ INTO @v FROM (SELECT 1 AS $a$) s', 'SELECT $$ INTO @v FROM (SELECT 1 AS $$) s'])('rejects MySQL INTO after dollar identifiers: %s', (sql) => {
      expect(validateSql(sql, undefined, 'mysql')).toEqual({
        valid: false, error: 'Forbidden SQL operation: SELECT INTO',
      })
    })

    it.each(['SELECT $$ into $$', 'SELECT $tag$ into $tag$'])('allows PostgreSQL dollar literals: %s', (sql) => {
      expect(validateSql(sql, undefined, 'postgresql')).toEqual({ valid: true })
    })

    it('allows a quote closed under the standard string interpretation', () => {
      expect(validateSql("SELECT 1 WHERE p = 'C:\\'", undefined, 'postgresql')).toEqual({ valid: true })
    })

    it('distinguishes unterminated quotes from INTO clauses', () => {
      expect(validateSql("SELECT 'abc")).toEqual({ valid: false, error: 'Unterminated SQL quote' })
      expect(validateSql("SELECT 'a\\' INTO @v, '")).toEqual({
        valid: false, error: 'Forbidden SQL operation: SELECT INTO',
      })
    })

    it.each(['menu', '_u', '1u', '$u'])('allows ampersands after an identifier ending in u: %s', (identifier) => {
      expect(validateSql(`SELECT ${identifier}&'3'`)).toEqual({ valid: true })
    })

    it.each(["SELECT U&'x'", 'SELECT u&"x"', "SELECT (U&'x')"])('rejects Unicode escapes at token boundaries: %s', (sql) => {
      expect(validateSql(sql)).toEqual({ valid: false, error: 'Encoding bypass detected: Unicode escape' })
    })

    it.each([
      `SELECT "dblink"('remote', 'SELECT 1')`,
      `SELECT public."dblink_exec"('remote', 'query')`,
      `SELECT U&"dbl\\0069nk"('remote', 'SELECT 1')`,
      `SELECT dblink_connect('x')`,
      `SELECT u&"x"`,
      `SELECT U&'\\0041'`,
      `SELECT 'prefixDBLINKsuffix'`,
    ])('rejects raw dblink and Unicode escape bypasses: %s', (sql) => {
      expect(validateSql(sql).valid).toBe(false)
    })

    it('allows ordinary ampersands and DML words in literals', () => {
      expect(validateSql("SELECT 'u & x'")).toEqual({ valid: true })
      expect(validateSql("SELECT 'insert'")).toEqual({ valid: true })
    })

    it.each([
      'WITH s AS (SELECT 1 AS a) INSERT INTO t SELECT a FROM s',
      'WITH s AS (SELECT 1) UPDATE t SET a = 1',
      'WITH s AS (SELECT 1) DELETE FROM t',
      'WITH s AS (DELETE FROM t RETURNING a) SELECT a FROM s',
      'SELECT * FROM users FOR UPDATE',
    ])('rejects non-leading DML even with write permissions: %s', (sql) => {
      expect(validateSql(sql, { insert: true, update: true, delete: true })).toEqual({
        valid: false,
        error: 'Data-modifying statements (including SELECT ... FOR UPDATE and CTE writes) must start with INSERT, UPDATE or DELETE',
      })
    })

    it.each(["SELECT 'abc", 'SELECT "abc', "SELECT 'abc INTO @v", 'SELECT "abc INTO @v'])('rejects unterminated quotes: %s', (sql) => {
      expect(validateSql(sql).valid).toBe(false)
    })

    it.each([
      'SELECT id INTO new_table FROM users',
      'SELECT id INTO @value FROM users',
      'SELECT dblink(\'remote\', \'SELECT 1\')',
      'SELECT dblink_exec(\'remote\', \'query\')',
      "SELECT 'dblink('",
      "SELECT 'DROP'",
    ])('rejects forbidden operations in raw SQL: %s', (sql) => {
      expect(validateSql(sql).valid).toBe(false)
    })

    it('allows INSERT INTO SELECT with insert permission', () => {
      expect(validateSql('INSERT INTO target SELECT * FROM source', {
        insert: true, update: false, delete: false,
      }).valid).toBe(true)
      expect(validateSql("SELECT 'into'").valid).toBe(true)
    })

    it.each([
      "SELECT * FROM t WHERE note LIKE '%into%'",
      'SELECT 1 AS "into"',
      'SELECT 1 AS `into`',
      'SELECT $$ into $$',
      'SELECT $tag$ into $tag$',
      'SELECT intox FROM t',
      "SELECT 'it''s into'",
      "SELECT 'SELECT x INTO t'",
      'SELECT 1 AS "a""into"',
      'SELECT 1 AS `a``into`',
    ])('allows INTO inside literals and identifiers: %s', (sql) => {
      expect(validateSql(sql, undefined, 'postgresql')).toEqual({ valid: true })
    })

    it.each([
      "INSERT INTO log SELECT 'went into', id FROM t",
      'INSERT IGNORE INTO t SELECT * FROM u',
      'INSERT LOW_PRIORITY IGNORE INTO t SELECT * FROM u',
      'INSERT DELAYED INTO t SELECT * FROM u',
      'INSERT HIGH_PRIORITY INTO t SELECT * FROM u',
      'INSERT INTO t (a) VALUES ((SELECT 1))',
    ])('allows INSERT INTO with insert permission: %s', (sql) => {
      expect(validateSql(sql, { insert: true, update: false, delete: false })).toEqual({ valid: true })
    })

    it.each([
      'SELECT a INTO b FROM c',
      'SELECT a FROM c INTO @v',
      'WITH s AS (SELECT 1) SELECT * INTO t2 FROM s',
      "SELECT 'a\\' INTO t",
      "SELECT 'a\\' x' INTO t 'tail'",
      'INSERT INTO t SELECT a INTO b FROM c',
      'SELECT foo$tag$ INTO target FROM t',
      'SELECT foo$$ INTO target FROM t',
      'SELECT 名$tag$ INTO target FROM t',
      'SELECT 1 $$ INTO @v',
      'SELECT 1 $tag$ INTO @v',
    ])('rejects real INTO clauses under either escape interpretation: %s', (sql) => {
      expect(validateSql(sql, { insert: true, update: false, delete: false })).toEqual({
        valid: false, error: 'Forbidden SQL operation: SELECT INTO',
      })
    })

    it('should allow valid SELECT queries', () => {
      expect(validateSql('SELECT * FROM users').valid).toBe(true)
      expect(validateSql('SELECT id, name FROM users WHERE id = 1').valid).toBe(true)
      expect(validateSql('select * from users').valid).toBe(true)
    })

    it('should allow WITH (CTE) queries', () => {
      expect(validateSql('WITH cte AS (SELECT * FROM users) SELECT * FROM cte').valid).toBe(true)
    })

    it('should allow EXPLAIN queries', () => {
      expect(validateSql('EXPLAIN SELECT * FROM users').valid).toBe(true)
    })

    it('should reject empty queries', () => {
      const result = validateSql('')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('SQL query is empty')
    })

    it('should reject whitespace-only queries', () => {
      const result = validateSql('   ')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('SQL query is empty')
    })

    it('should reject DROP statements', () => {
      const result = validateSql('DROP TABLE users')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: DROP')
    })

    it('should reject DELETE statements', () => {
      const result = validateSql('DELETE FROM users WHERE id = 1')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: DELETE')
    })

    it('should reject UPDATE statements', () => {
      const result = validateSql('UPDATE users SET name = "test" WHERE id = 1')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: UPDATE')
    })

    it('should reject INSERT statements', () => {
      const result = validateSql('INSERT INTO users (name) VALUES ("test")')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: INSERT')
    })

    it('should reject TRUNCATE statements', () => {
      const result = validateSql('TRUNCATE TABLE users')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: TRUNCATE')
    })

    it('should reject ALTER statements', () => {
      const result = validateSql('ALTER TABLE users ADD COLUMN age INT')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: ALTER')
    })

    it('should reject CREATE statements', () => {
      const result = validateSql('CREATE TABLE users (id INT)')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: CREATE')
    })

    it('should reject GRANT statements', () => {
      const result = validateSql('GRANT ALL ON users TO admin')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: GRANT')
    })

    it('should reject REVOKE statements', () => {
      const result = validateSql('REVOKE ALL ON users FROM admin')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: REVOKE')
    })

    it('should reject UNION-based injection', () => {
      const result = validateSql('SELECT * FROM users UNION SELECT * FROM passwords')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: UNION')
    })

    it('should reject UNION ALL injection', () => {
      const result = validateSql('SELECT id FROM users UNION ALL SELECT password FROM credentials')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Forbidden SQL operation: UNION')
    })

    it('should allow column names containing forbidden keywords as substrings', () => {
      expect(validateSql('SELECT UPDATED_AT FROM users').valid).toBe(true)
      expect(validateSql('SELECT CREATED_AT FROM users').valid).toBe(true)
      expect(validateSql('SELECT IS_DELETED FROM users').valid).toBe(true)
    })

    it('should allow SHOW statements', () => {
      expect(validateSql('SHOW TABLES').valid).toBe(true)
      expect(validateSql('SHOW COLUMNS FROM users').valid).toBe(true)
    })

    it('should allow DESCRIBE/DESC statements', () => {
      expect(validateSql('DESCRIBE users').valid).toBe(true)
      expect(validateSql('DESC users').valid).toBe(true)
    })

    it('should reject queries that do not start with allowed keywords', () => {
      const result = validateSql('CALL my_procedure()')
      expect(result.valid).toBe(false)
      expect(result.error).toContain('Only')
    })

    describe('comment injection detection', () => {
      it('should reject SQL dash comments', () => {
        const result = validateSql('SELECT * FROM users -- WHERE id = 1')
        expect(result.valid).toBe(false)
        expect(result.error).toBe('SQL comments are not allowed')
      })

      it('should reject C-style block comments', () => {
        expect(validateSql('SELECT * FROM users /* comment */').valid).toBe(false)
        expect(validateSql('SELECT */ FROM users').valid).toBe(false)
      })

      it('should reject MySQL hash comments', () => {
        const result = validateSql('SELECT * FROM users # comment')
        expect(result.valid).toBe(false)
        expect(result.error).toBe('SQL comments are not allowed')
      })

      describe('string literal false positive prevention', () => {
        it('should allow single-quoted string containing --', () => {
          const result = validateSql("SELECT '-- not a comment' FROM t")
          expect(result.valid).toBe(true)
        })

        it('should allow double-quoted string containing /* */', () => {
          const result = validateSql('SELECT "/* not a comment */" FROM t')
          expect(result.valid).toBe(true)
        })

        it('should allow string containing # character', () => {
          const result = validateSql("SELECT '#hashtag' FROM t")
          expect(result.valid).toBe(true)
        })

        it('should still reject real -- comment after a string literal', () => {
          const result = validateSql("SELECT 'text' FROM t -- real comment")
          expect(result.valid).toBe(false)
          expect(result.error).toBe('SQL comments are not allowed')
        })

        it('should still reject real /* comment even with string literals present', () => {
          const result = validateSql("SELECT 'text' FROM t /* comment */")
          expect(result.valid).toBe(false)
          expect(result.error).toBe('SQL comments are not allowed')
        })
      })
    })

    describe('multiple statement detection', () => {
      it('should reject multiple statements separated by semicolons', () => {
        const result = validateSql('SELECT 1; DELETE FROM users')
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Multiple SQL statements are not allowed')
      })

      it('should allow trailing semicolon', () => {
        expect(validateSql('SELECT * FROM users;').valid).toBe(true)
        expect(validateSql('SELECT * FROM users;  ').valid).toBe(true)
      })
    })

    describe('time-based blind injection detection', () => {
      it('should reject SLEEP function', () => {
        const result = validateSql("SELECT * FROM users WHERE id = 1 AND SLEEP(5)")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous function detected: SLEEP')
      })

      it('should reject BENCHMARK function', () => {
        const result = validateSql("SELECT BENCHMARK(1000000, SHA1('test'))")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous function detected: BENCHMARK')
      })

      it('should reject PG_SLEEP function', () => {
        const result = validateSql("SELECT * FROM users WHERE id = 1 AND PG_SLEEP(5)")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous function detected: PG_SLEEP')
      })

      it('should reject WAITFOR DELAY', () => {
        const result = validateSql("SELECT * FROM users; WAITFOR DELAY '0:0:5'")
        expect(result.valid).toBe(false)
        // Could match multiple statement or WAITFOR DELAY
        expect(result.valid).toBe(false)
      })

      it('should reject DBMS_LOCK.SLEEP', () => {
        const result = validateSql("SELECT DBMS_LOCK.SLEEP(5) FROM dual")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous function detected: DBMS_LOCK.SLEEP')
      })
    })

    describe('encoding bypass detection', () => {
      it('should reject hex literals', () => {
        const result = validateSql("SELECT * FROM users WHERE name = 0x61646D696E")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Encoding bypass detected: hex literal')
      })

      it('should reject CONVERT function', () => {
        const result = validateSql("SELECT CONVERT('admin' USING utf8)")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Encoding bypass detected: CONVERT')
      })

      it('should reject UNHEX function', () => {
        const result = validateSql("SELECT UNHEX('61646D696E')")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Encoding bypass detected: UNHEX')
      })
    })

    describe('filesystem and system access detection', () => {
      it('should reject LOAD DATA', () => {
        const result = validateSql("SELECT * FROM users WHERE LOAD DATA INFILE '/etc/passwd'")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: LOAD DATA')
      })

      it('should reject INTO OUTFILE', () => {
        const result = validateSql("SELECT * FROM users INTO OUTFILE '/tmp/data.csv'")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: INTO OUTFILE')
      })

      it('should reject INTO DUMPFILE', () => {
        const result = validateSql("SELECT * FROM users INTO DUMPFILE '/tmp/data.bin'")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: INTO DUMPFILE')
      })

      it('should reject xp_cmdshell', () => {
        const result = validateSql("SELECT xp_cmdshell('dir')")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: xp_cmdshell')
      })

      it('should reject xp_regread', () => {
        const result = validateSql("SELECT xp_regread('HKLM', 'key')")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: xp_regread')
      })

      it('should reject sp_executesql', () => {
        const result = validateSql("SELECT sp_executesql('SELECT 1')")
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Dangerous operation detected: sp_executesql')
      })
    })

    describe('subquery depth limiting', () => {
      it('should allow queries within depth limit', () => {
        const sql = 'SELECT * FROM a WHERE id IN (SELECT id FROM b WHERE id IN (SELECT id FROM c))'
        expect(validateSql(sql).valid).toBe(true)
      })

      it('should reject queries exceeding depth limit', () => {
        const sql = 'SELECT * FROM a WHERE id IN (SELECT id FROM b WHERE id IN (SELECT id FROM c WHERE id IN (SELECT id FROM d WHERE id IN (SELECT id FROM e))))'
        const result = validateSql(sql)
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Subquery nesting too deep (max 3 levels)')
      })
    })

    describe('EXEC/EXECUTE blocking', () => {
      it('should reject EXEC', () => {
        const result = validateSql('EXEC sp_who')
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Forbidden SQL operation: EXEC')
      })

      it('should reject EXECUTE', () => {
        const result = validateSql('EXECUTE sp_who')
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Forbidden SQL operation: EXECUTE')
      })

      it('should not false-positive on EXECUTED_AT column', () => {
        expect(validateSql('SELECT EXECUTED_AT FROM jobs').valid).toBe(true)
      })
    })

    describe('with writePermissions', () => {
      it('should allow INSERT when insert permission is granted', () => {
        const perms = { insert: true, update: false, delete: false }
        expect(validateSql('INSERT INTO users (name) VALUES ("test")', perms).valid).toBe(true)
      })

      it('should block INSERT when insert permission is not granted', () => {
        const perms = { insert: false, update: false, delete: false }
        const result = validateSql('INSERT INTO users (name) VALUES ("test")', perms)
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Forbidden SQL operation: INSERT')
      })

      it('should allow UPDATE when update permission is granted', () => {
        const perms = { insert: false, update: true, delete: false }
        expect(validateSql('UPDATE users SET name = "test" WHERE id = 1', perms).valid).toBe(true)
      })

      it('should block UPDATE when update permission is not granted', () => {
        const perms = { insert: false, update: false, delete: false }
        const result = validateSql('UPDATE users SET name = "test" WHERE id = 1', perms)
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Forbidden SQL operation: UPDATE')
      })

      it('should allow DELETE when delete permission is granted', () => {
        const perms = { insert: false, update: false, delete: true }
        expect(validateSql('DELETE FROM users WHERE id = 1', perms).valid).toBe(true)
      })

      it('should block DELETE when delete permission is not granted', () => {
        const perms = { insert: false, update: false, delete: false }
        const result = validateSql('DELETE FROM users WHERE id = 1', perms)
        expect(result.valid).toBe(false)
        expect(result.error).toBe('Forbidden SQL operation: DELETE')
      })

      it('should always block DDL regardless of writePermissions', () => {
        const perms = { insert: true, update: true, delete: true }
        expect(validateSql('DROP TABLE users', perms).valid).toBe(false)
        expect(validateSql('TRUNCATE TABLE users', perms).valid).toBe(false)
        expect(validateSql('ALTER TABLE users ADD COLUMN age INT', perms).valid).toBe(false)
        expect(validateSql('CREATE TABLE users (id INT)', perms).valid).toBe(false)
        expect(validateSql('GRANT ALL ON users TO admin', perms).valid).toBe(false)
        expect(validateSql('REVOKE ALL ON users FROM admin', perms).valid).toBe(false)
        expect(validateSql('SELECT * FROM users UNION SELECT * FROM passwords', perms).valid).toBe(false)
      })

      it('should still allow SELECT when writePermissions are granted', () => {
        const perms = { insert: true, update: true, delete: true }
        expect(validateSql('SELECT * FROM users', perms).valid).toBe(true)
      })

      it('should only allow SELECT when writePermissions is undefined (backward compat)', () => {
        expect(validateSql('SELECT * FROM users').valid).toBe(true)
        expect(validateSql('INSERT INTO users (name) VALUES ("test")').valid).toBe(false)
        expect(validateSql('UPDATE users SET name = "test"').valid).toBe(false)
        expect(validateSql('DELETE FROM users WHERE id = 1').valid).toBe(false)
      })

      it('should allow column names containing forbidden DML keywords as substrings', () => {
        const perms = { insert: false, update: false, delete: false }
        expect(validateSql('SELECT UPDATED_AT FROM users', perms).valid).toBe(true)
        expect(validateSql('SELECT INSERTED_AT FROM users', perms).valid).toBe(true)
        expect(validateSql('SELECT IS_DELETED FROM users', perms).valid).toBe(true)
      })

      it('should allow SHOW TABLES with writePermissions', () => {
        const perms = { insert: true, update: true, delete: true }
        const result = validateSql('SHOW TABLES', perms)
        expect(result.valid).toBe(true)
      })

      it('should reject unknown starting keywords', () => {
        const perms = { insert: true, update: true, delete: true }
        const result = validateSql('CALL my_procedure()', perms)
        expect(result.valid).toBe(false)
        expect(result.error).toContain('INSERT')
        expect(result.error).toContain('UPDATE')
        expect(result.error).toContain('DELETE')
      })
    })
  })

  describe('executeQuery', () => {
    describe.each(['mysql', 'postgresql'])('%s read-only execution', (engine) => {
      const credentials = {
        name: 'MAIN', engine, host: 'localhost', port: 1234,
        database: 'test', user: 'user', password: 'pass',
      }
      let query: jest.Mock
      let end: jest.Mock
      beforeEach(() => {
        query = jest.fn().mockResolvedValue(engine === 'mysql' ? [[{ id: 1 }]] : { rows: [{ id: 1 }] })
        end = jest.fn().mockResolvedValue(undefined)
        require('mysql2/promise').createConnection.mockResolvedValue({ query, end })
        require('pg').Client.mockImplementation(() => ({ query, end, connect: jest.fn().mockResolvedValue(undefined) }))
      })

      it('executes reads in a single read-only transaction', async () => {
        expect(await executeQuery(credentials, 'SELECT 1')).toEqual([{ id: 1 }])
        expect(query.mock.calls).toEqual(engine === 'mysql' ? [
          ['START TRANSACTION READ ONLY'], ['SELECT 1'], ['ROLLBACK'],
        ] : [
          ['BEGIN READ ONLY'],
          [{ text: 'SELECT 1', queryMode: 'extended' }], ['ROLLBACK'],
        ])
        if (engine === 'mysql') {
          expect(require('mysql2/promise').createConnection).toHaveBeenLastCalledWith(
            expect.objectContaining({ multipleStatements: false }),
          )
        }
        expect(end).toHaveBeenCalledTimes(1)
      })

      it.each([0, 1])('rolls back and closes after failure at step %s', async (step) => {
        const error = new Error('query failed')
        let call = 0
        query.mockImplementation(async () => {
          if (call++ === step) throw error
          return engine === 'mysql' ? [[{ id: 1 }]] : { rows: [{ id: 1 }] }
        })
        await expect(executeQuery(credentials, 'SELECT 1')).rejects.toThrow(error)
        expect(query).toHaveBeenLastCalledWith('ROLLBACK')
        expect(end).toHaveBeenCalledTimes(1)
      })

      it('closes the connection if rollback fails', async () => {
        const error = new Error('original query failed')
        query.mockImplementation(async (sql) => {
          if (sql === 'ROLLBACK') throw new Error('rollback failed')
          if (sql === 'START TRANSACTION READ ONLY' || sql === 'BEGIN READ ONLY') return
          throw error
        })
        await expect(executeQuery(credentials, 'SELECT 1')).rejects.toBe(error)
        expect(query).toHaveBeenLastCalledWith('ROLLBACK')
        expect(end).toHaveBeenCalledTimes(1)
      })

      it('closes the connection and preserves rows if only rollback fails', async () => {
        query.mockImplementation(async (sql) => {
          if (sql === 'ROLLBACK') throw new Error('rollback failed')
          return engine === 'mysql' ? [[{ id: 1 }]] : { rows: [{ id: 1 }] }
        })
        await expect(executeQuery(credentials, 'SELECT 1')).resolves.toEqual([{ id: 1 }])
        expect(end).toHaveBeenCalledTimes(1)
      })

      it.each(['INSERT INTO users VALUES (1)', 'UPDATE users SET id = 2', 'DELETE FROM users'])('preserves autocommit for %s', async (sql) => {
        await executeQuery(credentials, sql)
        expect(query.mock.calls).toEqual([[sql]])
      })
    })

    it('should execute MySQL query', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 1, name: 'test' }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      const result = await executeQuery(
        { name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306, database: 'testdb', user: 'root', password: 'pass' },
        'SELECT * FROM users',
      )

      expect(result).toEqual([{ id: 1, name: 'test' }])
      expect(mockConnection.end).toHaveBeenCalled()
    })

    it('should close MySQL connection even on error', async () => {
      const mockConnection = {
        query: jest.fn().mockRejectedValue(new Error('query failed')),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      await expect(executeQuery(
        { name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306, database: 'testdb', user: 'root', password: 'pass' },
        'SELECT * FROM users',
      )).rejects.toThrow('query failed')

      expect(mockConnection.end).toHaveBeenCalled()
    })

    it('should execute PostgreSQL query', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [{ id: 1, name: 'test' }] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      const result = await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'localhost', port: 5432, database: 'testdb', user: 'postgres', password: 'pass' },
        'SELECT * FROM users',
      )

      expect(result).toEqual([{ id: 1, name: 'test' }])
      expect(mockClient.end).toHaveBeenCalled()
    })

    it('should close PostgreSQL connection even on error', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockRejectedValue(new Error('pg error')),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await expect(executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'localhost', port: 5432, database: 'testdb', user: 'postgres', password: 'pass' },
        'SELECT * FROM users',
      )).rejects.toThrow('pg error')

      expect(mockClient.end).toHaveBeenCalled()
    })

    it('should enable SSL by default for non-localhost PostgreSQL', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'db.example.com', port: 5432, database: 'testdb', user: 'postgres', password: 'pass' },
        'SELECT 1',
      )

      expect(pg.Client).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: { rejectUnauthorized: false } }),
      )
    })

    it('should disable SSL for localhost PostgreSQL', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'localhost', port: 5432, database: 'testdb', user: 'postgres', password: 'pass' },
        'SELECT 1',
      )

      expect(pg.Client).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: false }),
      )
    })

    it('should disable SSL for 127.0.0.1 PostgreSQL', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: '127.0.0.1', port: 5432, database: 'testdb', user: 'postgres', password: 'pass' },
        'SELECT 1',
      )

      expect(pg.Client).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: false }),
      )
    })

    it('should respect explicit ssl disable mode for remote PostgreSQL', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'db.example.com', port: 5432, database: 'testdb', user: 'postgres', password: 'pass', ssl: { mode: 'disable' } },
        'SELECT 1',
      )

      expect(pg.Client).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: false }),
      )
    })

    it('should respect explicit ssl require mode for localhost PostgreSQL', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        query: jest.fn().mockResolvedValue({ rows: [] }),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const pg = require('pg')
      pg.Client.mockImplementation(() => mockClient)

      await executeQuery(
        { name: 'MAIN', engine: 'postgresql', host: 'localhost', port: 5432, database: 'testdb', user: 'postgres', password: 'pass', ssl: { mode: 'verify-full' } },
        'SELECT 1',
      )

      expect(pg.Client).toHaveBeenCalledWith(
        expect.objectContaining({ ssl: { rejectUnauthorized: true } }),
      )
    })

    it('should throw for unsupported engine', async () => {
      await expect(executeQuery(
        { name: 'MAIN', engine: 'sqlite', host: 'localhost', port: 0, database: 'test', user: 'u', password: 'p' },
        'SELECT 1',
      )).rejects.toThrow('Unsupported database engine: sqlite')
    })

    it('should throw for mssql engine', async () => {
      await expect(executeQuery(
        { name: 'MAIN', engine: 'mssql', host: 'localhost', port: 1433, database: 'test', user: 'sa', password: 'pass' },
        'SELECT 1',
      )).rejects.toThrow('MSSQL is not yet supported')
    })

    describe('MySQL SSL configuration', () => {
      const mysqlCreds = (ssl?: { mode: string }) => ({
        name: 'MAIN' as const, engine: 'mysql' as const, host: 'db.example.com', port: 3306,
        database: 'testdb', user: 'root', password: 'pass', ssl,
      })

      let mockConnection: { query: jest.Mock; end: jest.Mock }
      let mysql2: { createConnection: jest.Mock }

      beforeEach(() => {
        mockConnection = {
          query: jest.fn().mockResolvedValue([[{ id: 1 }]]),
          end: jest.fn().mockResolvedValue(undefined),
        }
        mysql2 = require('mysql2/promise')
        mysql2.createConnection.mockReset()
        mysql2.createConnection.mockResolvedValue(mockConnection)
      })

      it('should disable SSL when mode is disabled', async () => {
        await executeQuery(mysqlCreds({ mode: 'disabled' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toBeUndefined()
      })

      it('should set rejectUnauthorized=false for preferred mode', async () => {
        await executeQuery(mysqlCreds({ mode: 'preferred' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toEqual({ rejectUnauthorized: false })
      })

      it('should set rejectUnauthorized=false for required mode', async () => {
        await executeQuery(mysqlCreds({ mode: 'required' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toEqual({ rejectUnauthorized: false })
      })

      it('should set rejectUnauthorized=true for verify_ca mode', async () => {
        await executeQuery(mysqlCreds({ mode: 'verify_ca' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toEqual({ rejectUnauthorized: true })
      })

      it('should set rejectUnauthorized=true for verify_identity mode', async () => {
        await executeQuery(mysqlCreds({ mode: 'verify_identity' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toEqual({ rejectUnauthorized: true })
      })

      it('should disable SSL when no ssl config provided', async () => {
        await executeQuery(mysqlCreds(), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toBeUndefined()
      })

      it('should disable SSL for unknown mode', async () => {
        await executeQuery(mysqlCreds({ mode: 'unknown_mode' }), 'SELECT 1')
        const opts = mysql2.createConnection.mock.calls[0][0]
        expect(opts.ssl).toBeUndefined()
      })
    })

    describe('PostgreSQL SSL configuration', () => {
      const pgCreds = (host: string, ssl?: { mode: string }) => ({
        name: 'MAIN' as const, engine: 'postgresql' as const, host, port: 5432,
        database: 'testdb', user: 'postgres', password: 'pass', ssl,
      })

      let mockClient: { connect: jest.Mock; query: jest.Mock; end: jest.Mock }

      beforeEach(() => {
        mockClient = {
          connect: jest.fn().mockResolvedValue(undefined),
          query: jest.fn().mockResolvedValue({ rows: [] }),
          end: jest.fn().mockResolvedValue(undefined),
        }
        const pg = require('pg')
        pg.Client.mockImplementation(() => mockClient)
      })

      it('should set rejectUnauthorized=false for allow mode', async () => {
        const pg = require('pg')
        await executeQuery(pgCreds('db.example.com', { mode: 'allow' }), 'SELECT 1')
        expect(pg.Client).toHaveBeenCalledWith(
          expect.objectContaining({ ssl: { rejectUnauthorized: false } }),
        )
      })

      it('should set rejectUnauthorized=false for prefer mode', async () => {
        const pg = require('pg')
        await executeQuery(pgCreds('db.example.com', { mode: 'prefer' }), 'SELECT 1')
        expect(pg.Client).toHaveBeenCalledWith(
          expect.objectContaining({ ssl: { rejectUnauthorized: false } }),
        )
      })

      it('should set rejectUnauthorized=false for require mode', async () => {
        const pg = require('pg')
        await executeQuery(pgCreds('db.example.com', { mode: 'require' }), 'SELECT 1')
        expect(pg.Client).toHaveBeenCalledWith(
          expect.objectContaining({ ssl: { rejectUnauthorized: false } }),
        )
      })

      it('should set rejectUnauthorized=true for verify-ca mode', async () => {
        const pg = require('pg')
        await executeQuery(pgCreds('db.example.com', { mode: 'verify-ca' }), 'SELECT 1')
        expect(pg.Client).toHaveBeenCalledWith(
          expect.objectContaining({ ssl: { rejectUnauthorized: true } }),
        )
      })

      it('should disable SSL for unknown mode', async () => {
        const pg = require('pg')
        await executeQuery(pgCreds('db.example.com', { mode: 'unknown' }), 'SELECT 1')
        expect(pg.Client).toHaveBeenCalledWith(
          expect.objectContaining({ ssl: false }),
        )
      })
    })
  })

  describe('executeQueryWithTunnel', () => {
    beforeEach(() => {
      mockOpenSshTunnel.mockReset()
      mockOpenSsmTunnel.mockReset()
      require('mysql2/promise').createConnection.mockReset()
    })

    it('executes directly (no tunnel) when credentials have no ssh', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 1 }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)
      const getSshCredentials = jest.fn()
      const apiClient = { getSshCredentials } as unknown as ApiClient

      const result = await executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.example.com', port: 3306, database: 'testdb', user: 'root', password: 'pass' },
        'SELECT 1',
      )

      expect(result).toEqual([{ id: 1 }])
      expect(getSshCredentials).not.toHaveBeenCalled()
      expect(mockOpenSshTunnel).not.toHaveBeenCalled()
      const opts = mysql2.createConnection.mock.calls[0][0]
      expect(opts.host).toBe('db.example.com')
      expect(opts.port).toBe(3306)
    })

    it('opens an SSH tunnel and connects to the local endpoint when ssh is set', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 42 }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      const close = jest.fn().mockResolvedValue(undefined)
      mockOpenSshTunnel.mockResolvedValue({ host: '127.0.0.1', port: 15000, close })

      const sshCred = { hostId: 'host-1', hostname: '203.0.113.10', port: 22, username: 'ubuntu', authType: 'privateKey', privateKey: 'KEY' }
      const getSshCredentials = jest.fn().mockResolvedValue(sshCred)
      const apiClient = { getSshCredentials } as unknown as ApiClient

      const result = await executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-1' } },
        'SELECT 1',
      )

      expect(mockConnection.query.mock.calls).toEqual([['START TRANSACTION READ ONLY'], ['SELECT 1'], ['ROLLBACK']])
      expect(result).toEqual([{ id: 42 }])
      expect(getSshCredentials).toHaveBeenCalledWith('host-1')
      expect(mockOpenSshTunnel).toHaveBeenCalledWith(sshCred, { host: 'db.internal', port: 3306 })
      const opts = mysql2.createConnection.mock.calls[0][0]
      expect(opts.host).toBe('127.0.0.1')
      expect(opts.port).toBe(15000)
      expect(opts.user).toBe('root')
      expect(opts.database).toBe('testdb')
      expect(close).toHaveBeenCalled()
    })

    it.each(['ssh', 'ssm'])('enforces PostgreSQL read-only execution through %s tunnels', async (connectionType) => {
      const query = jest.fn().mockImplementation(async (sql) => {
        if (typeof sql === 'object') throw new Error('read failed')
        return { rows: [] }
      })
      const end = jest.fn().mockResolvedValue(undefined)
      require('pg').Client.mockImplementation(() => ({ query, end, connect: jest.fn().mockResolvedValue(undefined) }))
      const close = jest.fn().mockResolvedValue(undefined)
      const tunnel = { host: '127.0.0.1', port: 15000, close }
      mockOpenSshTunnel.mockResolvedValue(tunnel)
      mockOpenSsmTunnel.mockResolvedValue(tunnel)
      const apiClient = {
        getSshCredentials: jest.fn().mockResolvedValue({
          connectionType, instanceId: 'i-test', region: 'ap-northeast-1',
          awsCredentials: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' },
        }),
      } as unknown as ApiClient
      await expect(executeQueryWithTunnel(apiClient, {
        name: 'MAIN', engine: 'postgresql', host: 'db.internal', port: 5432,
        database: 'test', user: 'user', password: 'pass', ssh: { hostId: 'host-1' },
      }, 'SELECT 1')).rejects.toThrow('read failed')
      expect(query.mock.calls).toEqual([
        ['BEGIN READ ONLY'],
        [{ text: 'SELECT 1', queryMode: 'extended' }], ['ROLLBACK'],
      ])
      expect(end).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
    })

    it('closes the tunnel even when the query fails', async () => {
      const mockConnection = {
        query: jest.fn().mockRejectedValue(new Error('query boom')),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      const close = jest.fn().mockResolvedValue(undefined)
      mockOpenSshTunnel.mockResolvedValue({ host: '127.0.0.1', port: 15000, close })

      const getSshCredentials = jest.fn().mockResolvedValue({
        hostId: 'host-1', hostname: 'h', port: 22, username: 'u', authType: 'privateKey', privateKey: 'KEY',
      })
      const apiClient = { getSshCredentials } as unknown as ApiClient

      await expect(executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-1' } },
        'SELECT 1',
      )).rejects.toThrow('query boom')

      expect(close).toHaveBeenCalled()
    })

    it('opens an SSM tunnel when the credential connectionType is ssm', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 7 }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      require('mysql2/promise').createConnection.mockResolvedValue(mockConnection)

      const close = jest.fn().mockResolvedValue(undefined)
      mockOpenSsmTunnel.mockResolvedValue({ host: '127.0.0.1', port: 15005, close })

      const ssmCred = {
        hostId: 'host-ssm',
        connectionType: 'ssm',
        instanceId: 'i-0abc123',
        region: 'ap-northeast-1',
        awsCredentials: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' },
      }
      const getSshCredentials = jest.fn().mockResolvedValue(ssmCred)
      const apiClient = { getSshCredentials } as unknown as ApiClient

      const result = await executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-ssm' } },
        'SELECT 1',
      )

      expect(mockConnection.query.mock.calls).toEqual([['START TRANSACTION READ ONLY'], ['SELECT 1'], ['ROLLBACK']])
      expect(result).toEqual([{ id: 7 }])
      expect(getSshCredentials).toHaveBeenCalledWith('host-ssm')
      expect(mockOpenSsmTunnel).toHaveBeenCalledWith({
        instanceId: 'i-0abc123',
        region: 'ap-northeast-1',
        awsCredentials: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST' },
        target: { host: 'db.internal', port: 3306 },
      })
      expect(mockOpenSshTunnel).not.toHaveBeenCalled()
      const opts = require('mysql2/promise').createConnection.mock.calls[0][0]
      expect(opts.host).toBe('127.0.0.1')
      expect(opts.port).toBe(15005)
      expect(close).toHaveBeenCalled()
    })

    it('uses the plain SSH tunnel when connectionType is ssh', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 1 }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      require('mysql2/promise').createConnection.mockResolvedValue(mockConnection)

      const close = jest.fn().mockResolvedValue(undefined)
      mockOpenSshTunnel.mockResolvedValue({ host: '127.0.0.1', port: 16000, close })

      const sshCred = { hostId: 'host-1', hostname: 'h', port: 22, username: 'u', authType: 'privateKey', privateKey: 'KEY', connectionType: 'ssh' }
      const getSshCredentials = jest.fn().mockResolvedValue(sshCred)
      const apiClient = { getSshCredentials } as unknown as ApiClient

      await executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-1' } },
        'SELECT 1',
      )

      expect(mockOpenSshTunnel).toHaveBeenCalledWith(sshCred, { host: 'db.internal', port: 3306 })
      expect(mockOpenSsmTunnel).not.toHaveBeenCalled()
    })

    it('rejects tailscale credentials for DB tunneling', async () => {
      const getSshCredentials = jest.fn().mockResolvedValue({ hostId: 'host-ts', connectionType: 'tailscale' })
      const apiClient = { getSshCredentials } as unknown as ApiClient

      await expect(executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-ts' } },
        'SELECT 1',
      )).rejects.toThrow(/Tailscale .* not supported/)

      expect(mockOpenSshTunnel).not.toHaveBeenCalled()
      expect(mockOpenSsmTunnel).not.toHaveBeenCalled()
    })

    it('hard-errors on an unknown connectionType (no silent plain-SSH fallback)', async () => {
      const getSshCredentials = jest.fn().mockResolvedValue({ hostId: 'host-x', connectionType: 'wireguard' })
      const apiClient = { getSshCredentials } as unknown as ApiClient

      await expect(executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-x' } },
        'SELECT 1',
      )).rejects.toThrow(/Unsupported SSH connectionType for DB tunneling: "wireguard"/)

      expect(mockOpenSshTunnel).not.toHaveBeenCalled()
      expect(mockOpenSsmTunnel).not.toHaveBeenCalled()
    })

    it('rejects ssm credentials missing instanceId/region/awsCredentials', async () => {
      const getSshCredentials = jest.fn().mockResolvedValue({
        hostId: 'host-ssm', connectionType: 'ssm', region: 'ap-northeast-1',
        awsCredentials: { accessKeyId: 'AK', secretAccessKey: 'SK' },
        // instanceId missing
      })
      const apiClient = { getSshCredentials } as unknown as ApiClient

      await expect(executeQueryWithTunnel(
        apiClient,
        { name: 'MAIN', engine: 'mysql', host: 'db.internal', port: 3306, database: 'testdb', user: 'root', password: 'pass', ssh: { hostId: 'host-ssm' } },
        'SELECT 1',
      )).rejects.toThrow(/SSM DB tunnel requires instanceId/)

      expect(mockOpenSsmTunnel).not.toHaveBeenCalled()
    })
  })

  describe('registerDbQueryTool', () => {
    let toolCallback: (args: { name: string; sql: string }) => Promise<unknown>

    const setupTool = (credentialsOrError?: unknown, shouldReject = false) => {
      const mockServer = {
        tool: jest.fn().mockImplementation((_name: string, _desc: string, _schema: unknown, cb: typeof toolCallback) => {
          toolCallback = cb
        }),
      } as unknown as McpServer
      const getDbCredentials = jest.fn()
      if (shouldReject) {
        getDbCredentials.mockRejectedValue(credentialsOrError)
      } else if (credentialsOrError) {
        getDbCredentials.mockResolvedValue(credentialsOrError)
      }
      const mockClient = { getDbCredentials } as unknown as ApiClient
      registerDbQueryTool(mockServer, mockClient)
      return { mockServer, mockClient }
    }

    beforeEach(() => {
      setupTool({
        name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306,
        database: 'testdb', user: 'root', password: 'pass',
      })
    })

    it('should register the tool on the server', () => {
      expect(toolCallback).toBeDefined()
    })

    it('rejects MySQL dollar identifiers hiding INTO before connecting', async () => {
      const mysql2 = require('mysql2/promise')
      const connectionsBefore = mysql2.createConnection.mock.calls.length
      const result = await toolCallback({ name: 'MAIN', sql: 'SELECT $a$ INTO @v FROM (SELECT 1 AS $a$) s' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: Forbidden SQL operation: SELECT INTO' }],
        isError: true,
      })
      expect(mysql2.createConnection).toHaveBeenCalledTimes(connectionsBefore)
    })

    it('executes PostgreSQL dollar literals using the connection engine', async () => {
      const pg = require('pg')
      const query = jest.fn().mockResolvedValue({ rows: [{ value: ' into ' }] })
      pg.Client.mockImplementation(() => ({ connect: jest.fn(), query, end: jest.fn() }))
      setupTool({
        name: 'MAIN', engine: 'postgresql', host: 'localhost', port: 5432,
        database: 'testdb', user: 'postgres', password: 'pass',
      })
      const sql = 'SELECT $$ into $$'
      expect(await toolCallback({ name: 'MAIN', sql })).toEqual({
        content: [{ type: 'text', text: JSON.stringify([{ value: ' into ' }], null, 2) }],
      })
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ text: sql, queryMode: 'extended' }))
    })

    it('should return error for DDL SQL', async () => {
      const result = await toolCallback({ name: 'MAIN', sql: 'DROP TABLE users' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: Forbidden SQL operation: DROP' }],
        isError: true,
      })
    })

    it('should return error for empty SQL', async () => {
      const result = await toolCallback({ name: 'MAIN', sql: '' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: SQL query is empty' }],
        isError: true,
      })
    })

    it('should handle API errors', async () => {
      setupTool(new Error('Unauthorized'), true)

      const result = await toolCallback({ name: 'MAIN', sql: 'SELECT 1' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: Unauthorized' }],
        isError: true,
      })
    })

    it('should execute query and return results', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([[{ id: 1 }]]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      setupTool({
        name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306,
        database: 'testdb', user: 'root', password: 'pass',
      })

      const result = await toolCallback({ name: 'MAIN', sql: 'SELECT * FROM users' })
      expect(result).toEqual({
        content: [{ type: 'text', text: JSON.stringify([{ id: 1 }], null, 2) }],
      })
    })

    it('should allow INSERT when credentials have insert permission', async () => {
      const mockConnection = {
        query: jest.fn().mockResolvedValue([{ affectedRows: 1 }]),
        end: jest.fn().mockResolvedValue(undefined),
      }
      const mysql2 = require('mysql2/promise')
      mysql2.createConnection.mockResolvedValue(mockConnection)

      setupTool({
        name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306,
        database: 'testdb', user: 'root', password: 'pass',
        writePermissions: { insert: true, update: false, delete: false },
      })

      const result = await toolCallback({ name: 'MAIN', sql: 'INSERT INTO users (name) VALUES ("test")' })
      expect(result).not.toHaveProperty('isError')
    })

    it('should block INSERT when credentials lack insert permission', async () => {
      setupTool({
        name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306,
        database: 'testdb', user: 'root', password: 'pass',
        writePermissions: { insert: false, update: false, delete: false },
      })

      const result = await toolCallback({ name: 'MAIN', sql: 'INSERT INTO users (name) VALUES ("test")' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: Forbidden SQL operation: INSERT' }],
        isError: true,
      })
    })

    it('should block write operations when credentials have no writePermissions', async () => {
      setupTool({
        name: 'MAIN', engine: 'mysql', host: 'localhost', port: 3306,
        database: 'testdb', user: 'root', password: 'pass',
      })

      const result = await toolCallback({ name: 'MAIN', sql: 'DELETE FROM users WHERE id = 1' })
      expect(result).toEqual({
        content: [{ type: 'text', text: 'Error: Forbidden SQL operation: DELETE' }],
        isError: true,
      })
    })
  })
})
