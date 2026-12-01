import test from "node:test";
import assert from "node:assert/strict";
import {copyFile,mkdtemp,mkdir,readFile,readdir,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {bootstrapLegacySqlite,classifyFilesystem,parseMountInfo,SqliteStorageManager} from "../dist/sqlite-storage.js";

const config=root=>({role:"executor",host:"127.0.0.1",port:1,runnerVersion:"test",codexCommand:"codex",requestBodyLimit:1,jobRequestBodyLimit:1,deviceAuthCompatible:true,stateDirectory:join(root,"runner"),jobDurationMs:1000,codexHome:join(root,"codex"),sqliteHome:join(root,"sqlite"),sqliteBackupRoot:join(root,"codex/.adt/sqlite-backups"),sqliteBackupIntervalMs:60000,sqliteBackupRetention:2});
const sqlite=(path,sql)=>execFileSync("sqlite3",[path,sql]).toString().trim();
async function fixture(){const root=await mkdtemp(join(tmpdir(),"adt-storage-test-")),value=config(root);await mkdir(value.codexHome,{recursive:true});return{root,value,cleanup:()=>rm(root,{recursive:true,force:true})}}

test("mount classification selects the deepest mount and rejects network SQLite filesystems",()=>{const mounts=parseMountInfo("1 2 0:1 / / rw - ext4 /dev/root rw\n2 1 0:2 / /data/codex rw - nfs4 server:/codex rw\n3 1 0:3 / /data/codex-sqlite rw - ext4 /dev/vdb rw");assert.equal(classifyFilesystem("/data/codex/state.sqlite",mounts),"network");assert.equal(classifyFilesystem("/data/codex-sqlite/state.sqlite",mounts),"local")});

test("legacy bootstrap copies sidecars, preserves source, and never overwrites initialized state",async()=>{const f=await fixture();try{await writeFile(join(f.value.codexHome,"state.sqlite"),"db");await writeFile(join(f.value.codexHome,"state.sqlite-wal"),"wal");await bootstrapLegacySqlite(f.value);assert.equal(await readFile(join(f.value.sqliteHome,"state.sqlite-wal"),"utf8"),"wal");assert.equal(await readFile(join(f.value.codexHome,"state.sqlite"),"utf8"),"db");await writeFile(join(f.value.sqliteHome,"state.sqlite"),"local");await bootstrapLegacySqlite(f.value);assert.equal(await readFile(join(f.value.sqliteHome,"state.sqlite"),"utf8"),"local")}finally{await f.cleanup()}});

test("bootstrap retains promotion and rollback causes and refuses to reuse a partial copy", async t => {
  const f=await fixture();t.after(f.cleanup);
  await writeFile(join(f.value.codexHome,"one.sqlite"),"one");
  await writeFile(join(f.value.codexHome,"two.sqlite"),"two");
  const secret="private bootstrap path";
  await assert.rejects(bootstrapLegacySqlite(f.value,{copyFile,writeFile,
    rename:async(source,target)=>{
      if(target.endsWith("two.sqlite"))throw Object.assign(new Error(secret),{code:"ENOSPC"});
      return rename(source,target);
    },
    remove:async(path,options)=>{
      if(path.endsWith("one.sqlite"))throw Object.assign(new Error(secret),{code:"EACCES"});
      return rm(path,options);
    },
  }),error=>{
    assert.equal(error.details.failureCause,"filesystem_full");
    assert.equal(error.details.secondaryCause,"filesystem_permission_denied");
    assert.doesNotMatch(JSON.stringify(error),new RegExp(secret));return true;
  });
  await assert.rejects(bootstrapLegacySqlite(f.value),error=>error.details.failureCause==="sqlite_bootstrap_cleanup_failed");
});

for(const failure of ["promotion","marker"])test(`bootstrap ${failure} failure removes every introduced file and is retryable`,async()=>{const f=await fixture();try{await writeFile(join(f.value.codexHome,"one.sqlite"),"one");await writeFile(join(f.value.codexHome,"two.sqlite"),"two");let promotions=0;const operations={copyFile,writeFile,rename:async(source,target)=>{if(failure==="promotion"&&++promotions===2)throw new Error("injected");if(failure==="marker"&&source.endsWith(".adt-bootstrap-v1"))throw new Error("injected");return rename(source,target)}};await assert.rejects(bootstrapLegacySqlite(f.value,operations),/sqlite_bootstrap_failed/);assert.deepEqual(await readdir(f.value.sqliteHome),[]);await bootstrapLegacySqlite(f.value);assert.deepEqual((await readdir(f.value.sqliteHome)).sort(),[".adt-bootstrap-v1","one.sqlite","two.sqlite"])}finally{await f.cleanup()}});

test("online backups are standalone, checksummed, retained, and traversal is rejected",async(t)=>{try{execFileSync("sqlite3",["-version"],{stdio:"ignore"})}catch{return t.skip("sqlite3 unavailable")};const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});sqlite(join(f.value.sqliteHome,"state.sqlite"),"PRAGMA journal_mode=WAL; CREATE TABLE value(v); INSERT INTO value VALUES('safe');");const manager=new SqliteStorageManager(f.value,"0.159.3"),first=await manager.createBackup(),second=await manager.createBackup(),third=await manager.createBackup(),listed=await manager.list();assert.equal(listed.length,2);assert.equal(listed[0].backupId,third.backupId);assert.ok(!listed.some(x=>x.backupId===first.backupId));const files=await readdir(join(f.value.sqliteBackupRoot,second.backupId));assert.ok(files.includes("manifest.json"));assert.ok(!files.some(x=>x.endsWith("-wal")||x.endsWith("-shm")));assert.equal(sqlite(join(f.value.sqliteBackupRoot,second.backupId,"state.sqlite"),"PRAGMA integrity_check;"),"ok");await assert.rejects(()=>manager.restore("../../etc",{closeAndWait:async()=>{},ready:async()=>true}),/invalid_backup_id/)}finally{await f.cleanup()}});

test("restore waits for quiescence before replacement and removes stale WAL state",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});const path=join(f.value.sqliteHome,"state.sqlite");sqlite(path,"CREATE TABLE value(v); INSERT INTO value VALUES('backup');");const manager=new SqliteStorageManager(f.value,"0.159.3"),backup=await manager.createBackup();sqlite(path,"UPDATE value SET v='current'; PRAGMA wal_checkpoint(TRUNCATE);");await writeFile(`${path}-wal`,"stale");let release;const shutdown=new Promise(resolve=>{release=resolve}),restore=manager.restore(backup.backupId,{closeAndWait:()=>shutdown,ready:async()=>true});await new Promise(resolve=>setTimeout(resolve,20));assert.equal(sqlite(path,"SELECT v FROM value;"),"current");release();await restore;assert.equal(sqlite(path,"SELECT v FROM value;"),"backup");assert.equal((await readdir(f.value.sqliteHome)).some(name=>name.endsWith("-wal")||name.endsWith("-shm")),false)}finally{await f.cleanup()}});

test("restore readiness failure rolls back the pre-restore SQLite state",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});const path=join(f.value.sqliteHome,"state.sqlite");sqlite(path,"CREATE TABLE value(v); INSERT INTO value VALUES('backup');");const manager=new SqliteStorageManager(f.value,"0.159.3"),backup=await manager.createBackup();sqlite(path,"UPDATE value SET v='current';");let readiness=0;await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{},ready:async()=>++readiness>1}),/restore_failed_rolled_back/);assert.equal(sqlite(path,"SELECT v FROM value;"),"current")}finally{await f.cleanup()}});

test("executor maintenance and execution admission are atomic",async()=>{const {ExecutorAdmissionGate}=await import("../dist/executor.js"),gate=new ExecutorAdmissionGate();gate.reserveRestore();assert.throws(()=>gate.reserveExecution(),/runner_busy/);gate.releaseRestore();gate.reserveExecution();assert.throws(()=>gate.reserveRestore(),/runner_busy/);gate.releaseExecution();gate.reserveRestore();gate.releaseRestore()});

test("all large local staging stays beneath the mounted SQLite home",async()=>{
  const {localStagingPrefix}=await import("../dist/sqlite-storage.js");
  const sqliteHome="/data/codex-sqlite";
  for(const purpose of ["bootstrap","backup","restore","pre-restore"]){
    const prefix=localStagingPrefix(sqliteHome,purpose);
    assert.ok(prefix.startsWith(`${sqliteHome}/.adt-${purpose}-`));
    assert.notEqual(prefix.startsWith("/data/.adt-"),true);
    assert.notEqual(prefix.startsWith("/tmp/"),true);
  }
});

test("unconfirmed App Server shutdown performs no SQLite mutation",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});const path=join(f.value.sqliteHome,"state.sqlite");sqlite(path,"CREATE TABLE value(v); INSERT INTO value VALUES('backup');");const manager=new SqliteStorageManager(f.value,"0.159.3"),backup=await manager.createBackup();sqlite(path,"UPDATE value SET v='current';");await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{throw new Error("app_server_shutdown_unconfirmed")},ready:async()=>true}),/app_server_shutdown_unconfirmed/);assert.equal(sqlite(path,"SELECT v FROM value;"),"current");assert.equal((await readdir(f.value.sqliteHome)).some(name=>name.startsWith(".adt-pre-restore-")),false)}finally{await f.cleanup()}});

test("rollback failure preserves every original in local safety storage and fails closed",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});const path=join(f.value.sqliteHome,"state.sqlite");sqlite(path,"CREATE TABLE value(v); INSERT INTO value VALUES('backup');");const creator=new SqliteStorageManager(f.value,"0.159.3"),backup=await creator.createBackup();sqlite(path,"UPDATE value SET v='current';");const operations={copyFile:async(source,target,mode)=>{if(source.includes(".adt-pre-restore-")&&source.endsWith("state.sqlite"))throw new Error("injected rollback failure");return copyFile(source,target,mode)},rename,rm,writeFile},manager=new SqliteStorageManager(f.value,"0.159.3",operations);await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{},ready:async()=>false}),/restore_rollback_failed/);const safety=(await readdir(f.value.sqliteHome)).find(name=>name.startsWith(".adt-pre-restore-"));assert.ok(safety);assert.equal(sqlite(join(f.value.sqliteHome,safety,"state.sqlite"),"SELECT v FROM value;"),"current");assert.equal(await readFile(join(f.value.sqliteHome,safety,".adt-recovery-required"),"utf8"),"restore rollback incomplete\n");const status=await manager.status();assert.equal(status.operation,"restore");assert.equal(status.warning,"restore_recovery_required")}finally{await f.cleanup()}});

test("rollback readiness failure keeps the complete safety copy",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});const path=join(f.value.sqliteHome,"state.sqlite");sqlite(path,"CREATE TABLE value(v); INSERT INTO value VALUES('backup');");const creator=new SqliteStorageManager(f.value,"0.159.3"),backup=await creator.createBackup();sqlite(path,"UPDATE value SET v='current';");const manager=new SqliteStorageManager(f.value,"0.159.3");await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{},ready:async()=>false}),error=>error.code==="restore_rollback_failed"&&error.details.failureCause==="sqlite_restore_readiness_failed"&&error.details.secondaryCause==="sqlite_rollback_readiness_failed");const safety=(await readdir(f.value.sqliteHome)).find(name=>name.startsWith(".adt-pre-restore-"));assert.ok(safety);assert.equal(sqlite(join(f.value.sqliteHome,safety,"state.sqlite"),"SELECT v FROM value;"),"current")}finally{await f.cleanup()}});

test("rollback uncertainty permanently poisons executor admission",async()=>{const {ExecutorAdmissionGate}=await import("../dist/executor.js"),gate=new ExecutorAdmissionGate();gate.reserveRestore();gate.failClosed();gate.releaseRestore();assert.equal(gate.restoring(),true);assert.throws(()=>gate.reserveExecution(),/runner_busy/);assert.throws(()=>gate.reserveRestore(),/runner_busy/)});

test("partial rollback retains all originals and recovery marker blocks restart",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});for(const [name,value] of [["one.sqlite","backup-one"],["two.sqlite","backup-two"]])sqlite(join(f.value.sqliteHome,name),`CREATE TABLE value(v); INSERT INTO value VALUES('${value}');`);const creator=new SqliteStorageManager(f.value,"0.159.3"),backup=await creator.createBackup();sqlite(join(f.value.sqliteHome,"one.sqlite"),"UPDATE value SET v='current-one';");sqlite(join(f.value.sqliteHome,"two.sqlite"),"UPDATE value SET v='current-two';");let safetyCopies=0;const operations={copyFile:async(source,target,mode)=>{if(source.includes(".adt-pre-restore-")&&++safetyCopies===2)throw new Error("injected after first");return copyFile(source,target,mode)},rename,rm,writeFile},manager=new SqliteStorageManager(f.value,"0.159.3",operations);await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{},ready:async()=>false}),/restore_rollback_failed/);const safety=(await readdir(f.value.sqliteHome)).find(name=>name.startsWith(".adt-pre-restore-"));assert.ok(safety);assert.equal(sqlite(join(f.value.sqliteHome,safety,"one.sqlite"),"SELECT v FROM value;"),"current-one");assert.equal(sqlite(join(f.value.sqliteHome,safety,"two.sqlite"),"SELECT v FROM value;"),"current-two");await assert.rejects(new SqliteStorageManager(f.value,"0.159.3").initialize(),/restore_recovery_required/)}finally{await f.cleanup()}});

test("failure while creating pre-restore safety rolls back without deleting unmoved originals",async()=>{const f=await fixture();try{await mkdir(f.value.sqliteHome,{recursive:true});for(const name of ["one.sqlite","two.sqlite"])sqlite(join(f.value.sqliteHome,name),`CREATE TABLE value(v); INSERT INTO value VALUES('current-${name}');`);const creator=new SqliteStorageManager(f.value,"0.159.3"),backup=await creator.createBackup();let safetyMoves=0;const operations={copyFile,rename:async(source,target)=>{if(target.includes(".adt-pre-restore-")&&++safetyMoves===2)throw new Error("injected safety move");return rename(source,target)},rm,writeFile},manager=new SqliteStorageManager(f.value,"0.159.3",operations);await assert.rejects(manager.restore(backup.backupId,{closeAndWait:async()=>{},ready:async()=>true}),/restore_failed_rolled_back/);for(const name of ["one.sqlite","two.sqlite"])assert.equal(sqlite(join(f.value.sqliteHome,name),"SELECT v FROM value;"),`current-${name}`);assert.equal((await readdir(f.value.sqliteHome)).some(name=>name.startsWith(".adt-pre-restore-")),false)}finally{await f.cleanup()}});

test("backup status distinguishes empty inventory from an unavailable directory", async () => {
  const f = await fixture();
  try {
    const storage = new SqliteStorageManager(f.value);
    assert.equal((await storage.status()).retainedBackupCount, 0);
    await rm(f.value.sqliteBackupRoot, { recursive: true, force: true });
    await writeFile(f.value.sqliteBackupRoot, "synthetic-private-backup-file");
    await assert.rejects(storage.status(), error => error.code === "backup_inventory_unavailable" &&
      !JSON.stringify(error).includes("synthetic-private-backup-file"));
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
test("backup process and cleanup failure remain separate while maintenance returns to idle", async () => {
 const f = await fixture();
 try {
  await mkdir(f.value.sqliteHome, { recursive: true });
  await writeFile(join(f.value.sqliteHome, "broken.sqlite"), "private malformed database");
  const storage = new SqliteStorageManager(f.value, "0.159.3", {
   copyFile, rename, writeFile,
   async rm(path, options) {
    if (path.startsWith(join(f.value.sqliteHome, ".adt-backup-"))) throw new Error("private cleanup path");
    await rm(path, options);
   },
  });
  await assert.rejects(storage.createBackup(), error => {
   assert.equal(error.code, "sqlite_backup_failed");
   assert.equal(error.details.failureCause, "sqlite_backup_process_failed");
   assert.equal(error.details.secondaryCause, "sqlite_backup_cleanup_failed");
   assert.doesNotMatch(JSON.stringify(error), /private malformed database|private cleanup path/);
   return true;
  });
  const status = await storage.status();
  assert.equal(status.operation, "idle");
  assert.equal(status.lastBackupFailure.failureCause, "sqlite_backup_process_failed");
  assert.equal(status.lastBackupFailure.secondaryCause, "sqlite_backup_cleanup_failed");
  assert.equal(status.latestBackupId, undefined);
 } finally { await f.cleanup(); }
});


test("backup inventory distinguishes invalid and unreadable sets while keeping valid backups", async () => {
  const f = await fixture();
  try {
    await mkdir(f.value.sqliteHome, { recursive: true });
    sqlite(join(f.value.sqliteHome, "state.sqlite"), "CREATE TABLE evidence(value);");
    const storage = new SqliteStorageManager(f.value, "0.159.3");
    const valid = await storage.createBackup();
    const invalid = join(f.value.sqliteBackupRoot, "b-20000101T000000Z-aaaaaaaaaaaa");
    const unreadable = join(f.value.sqliteBackupRoot, "b-20000101T000001Z-bbbbbbbbbbbb");
    await mkdir(invalid);
    await mkdir(unreadable);
    await writeFile(join(invalid, "manifest.json"), "{synthetic-private-invalid-manifest");
    const inventory = await storage.inventory();
    assert.deepEqual(inventory.backups.map(item => item.backupId), [valid.backupId]);
    assert.deepEqual(inventory.omittedBackupSets, { unreadable: 1, invalid: 1 });
    assert.deepEqual((await storage.status()).omittedBackupSets, inventory.omittedBackupSets);
    assert.doesNotMatch(JSON.stringify(inventory), /synthetic-private-invalid-manifest/);
  } finally {
    await f.cleanup();
  }
});
test("restore cleanup failure keeps the primary rollback result and preserves maintenance", async () => {
 const f = await fixture();
 try {
  await mkdir(f.value.sqliteHome, { recursive: true });
  const path = join(f.value.sqliteHome, "state.sqlite");
  sqlite(path, "CREATE TABLE value(v); INSERT INTO value VALUES('backup');");
  const backup = await new SqliteStorageManager(f.value, "0.159.3").createBackup();
  sqlite(path, "UPDATE value SET v='current';");
  const storage = new SqliteStorageManager(f.value, "0.159.3", {
   copyFile, rename, writeFile,
   async rm(directory, options) {
    if (directory.startsWith(join(f.value.sqliteHome, ".adt-restore-"))) {
     throw Object.assign(new Error("private-cleanup-path"), { code: "EACCES" });
    }
    await rm(directory, options);
   },
  });
  let readyChecks = 0;
  await assert.rejects(storage.restore(backup.backupId, {
   closeAndWait: async () => {}, ready: async () => ++readyChecks > 1,
  }), error => error.code === "restore_failed_rolled_back" && error.details.failureCause === "sqlite_restore_readiness_failed");
  assert.equal(sqlite(path, "SELECT v FROM value;"), "current");
  assert.equal((await storage.status()).operation, "restore");
 } finally {
  await f.cleanup();
 }
});
