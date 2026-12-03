import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { type Analysis, analysisDigest, modelHash, semanticResult } from './analysis.js';
import { record, reject } from './contracts.js';
import { hash, stable } from './samples.js';

export interface RunHeader {
  number: number;
  name: string;
  createdAt: string;
  captureHash: string;
  profileHash: string;
  analysisHash: string;
}

interface Archived {
  header: RunHeader;
  report: Analysis;
}
interface Register {
  version: 1;
  entries: Archived[];
}

interface Envelope {
  checksum: string;
  register: Register;
}

function checkName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
    reject('name','档案编号不符合约定');
  }
}

function checkReport(report: Analysis): void {
  const summary=analysisDigest(report.captureHash,report.profileHash,semanticResult(report.lanes),
    modelHash(report));
  if (report.version!==1 || report.analysisHash!==summary) {
    reject('archive','分析报告与记录的语义摘要不一致');
  }
}

function headerFor(report: Analysis, name: string, number: number, date: Date): RunHeader {
  return {
    number,
    name,
    createdAt:date.toISOString(),
    captureHash:report.captureHash,
    profileHash:report.profileHash,
    analysisHash:report.analysisHash,
  };
}

function validate(envelope: unknown): Register {
  const data=record(envelope,'archive');
  const register=data.register as Register;
  if (!register || register.version!==1 || !Array.isArray(register.entries)
      || typeof data.checksum!=='string' || data.checksum!==hash(register)) {
    reject('archive','文件版本或完整性校验失败');
  }
  const seen=new Set<string>();
  for (const [index,entry] of register.entries.entries()) {
    const { header, report }=entry;
    if (!header || !report || header.number!==index + 1 || seen.has(header.name) ||
      header.analysisHash!==report.analysisHash || header.captureHash!==report.captureHash ||
      header.profileHash!==report.profileHash || !Number.isFinite(Date.parse(header.createdAt))) {
      reject('archive','运行编号或报告引用不一致');
    }
    checkName(header.name);
    checkReport(report);
    seen.add(header.name);
  }
  return register;
}

function atomicWrite(path: string, content: string): void {
  const temporary=path+'.'+randomUUID()+'.tmp';
  let handle: number | undefined;
  try {
    handle=openSync(temporary,'wx',0o600);
    writeFileSync(handle,content,'utf8');
    fsyncSync(handle);
    closeSync(handle);
    handle=undefined;
    renameSync(temporary,path);
    const directory=openSync(dirname(path),'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if (handle!==undefined) {
      closeSync(handle);
    }
    if (existsSync(temporary)) {
      unlinkSync(temporary);
    }
  }
}

function isCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code===code;
}

interface Lock {
  pid: number;
  token: string;
}

function active(pid: number): boolean {
  try {
    process.kill(pid,0);
    return true;
  } catch (error) {
    if (isCode(error,'ESRCH')) {
      return false;
    }
    throw error;
  }
}

export class Journal {
  readonly path: string;
  private readonly lock: string;

  constructor(path: string) {
    this.path=resolve(path);
    this.lock=this.path+'.lock';
  }

  private load(): Register {
    let raw: string;
    try {
      raw=readFileSync(this.path,'utf8');
    } catch (error) {
      if (isCode(error,'ENOENT')) {
        return {version:1,entries:[]};
      }
      throw error;
    }
    let value: unknown;
    try {
      value=JSON.parse(raw);
    } catch {
      reject('archive','文件并非有效 JSON');
    }
    return validate(value);
  }

  private lockForWrite(): Lock {
    mkdirSync(dirname(this.path),{recursive:true});
    let handle: number;
    try {
      handle=openSync(this.lock,'wx',0o600);
    } catch (error) {
      if (isCode(error,'EEXIST')) {
        reject('archive','已有分析保存操作在运行，稍后重试');
      }
      throw error;
    }
    const owner={pid:process.pid,token:randomUUID()};
    try {
      writeFileSync(handle,stable(owner));
      fsyncSync(handle);
    } catch (error) {
      unlinkSync(this.lock);
      throw error;
    } finally {
      closeSync(handle);
    }
    return owner;
  }

  private owner(): Lock {
    const lock=record(JSON.parse(readFileSync(this.lock,'utf8')),'lock');
    if (typeof lock.pid!=='number' || !Number.isSafeInteger(lock.pid) || lock.pid<=0 ||
        typeof lock.token!=='string' || !lock.token) {
      reject('archive','锁文件格式无效，需人工检查');
    }
    return {pid:lock.pid,token:lock.token};
  }

  recover(): boolean {
    if (!existsSync(this.lock)) {
      return false;
    }
    const first=statSync(this.lock);
    const owner=this.owner();
    if (active(owner.pid)) {
      reject('archive','持锁程序仍在运行');
    }
    this.load();
    const current=statSync(this.lock);
    if (first.ino!==current.ino || first.dev!==current.dev || owner.token!==this.owner().token) {
      reject('archive','锁文件已经变化');
    }
    unlinkSync(this.lock);
    return true;
  }

  save(name: string, report: Analysis, time=new Date()): RunHeader {
    checkName(name);
    checkReport(report);
    const owner=this.lockForWrite();
    try {
      const register=this.load();
      const prior=register.entries.find(entry => entry.header.name===name);
      if (prior) {
        if (stable(prior.report)!==stable(report)) {
          reject(name,'该运行编号已保存另一份报告');
        }
        return prior.header;
      }
      if (register.entries.length>=100) {
        reject('archive','归档已满，请为新的采集另建文件');
      }
      const header=headerFor(report,name,register.entries.length + 1,time);
      register.entries.push({header,report});
      const envelope: Envelope={checksum:hash(register),register};
      atomicWrite(this.path,stable(envelope)+'\n');
      return header;
    } finally {
      if (this.owner().token===owner.token) {
        unlinkSync(this.lock);
      }
    }
  }

  list(meet?: string): RunHeader[] {
    return this.load().entries.filter(entry => !meet || entry.report.meet===meet).map(entry => entry.header);
  }

  get(name: string): Analysis {
    checkName(name);
    const entry=this.load().entries.find(item => item.header.name===name);
    if (!entry) {
      reject(name,'归档中没有该运行');
    }
    return entry.report;
  }
}

