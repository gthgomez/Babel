import {createHash} from 'node:crypto'
import {lstatSync,readlinkSync,openSync,closeSync,fstatSync,readFileSync,constants,type BigIntStats} from 'node:fs'
import {resolve,relative,win32,posix} from 'node:path'
import {recoveryTargetIdentity, recoveryWorkspaceRevision} from './recoveryIdentity.js'
import {isCredentialTargetPath} from '../autonomyEnforcement.js'

type FileFact = { kind:'missing' } | { kind:'file'|'link'; dev:string; ino:string; mode:string; hash:string }
export interface RecoveryPatchSnapshot { index:string; files:Map<string,FileFact> }
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')

/** Bounded to the selected repository; no following a switched file handle. */
export function recoveryPatchFileFact(root:string,path:string):FileFact {
  if(isCredentialTargetPath(path)||recoveryTargetIdentity(root,path)===null)throw Error('Uncontained recovery patch input')
  const absolute=resolve(root,path)
  let stat:BigIntStats
  try{stat=lstatSync(absolute,{bigint:true})}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {kind:'missing'};throw error}
  if(recoveryTargetIdentity(root,path)===null)throw Error('Recovery path switched')
  if(stat.isSymbolicLink())return {kind:'link',dev:String(stat.dev),ino:String(stat.ino),mode:String(stat.mode),hash:hash(readlinkSync(absolute))}
  if(!stat.isFile())throw Error('Recovery input is not a file')
  const fd=openSync(absolute,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    const opened=fstatSync(fd,{bigint:true})
    if(!opened.isFile()||opened.dev!==stat.dev||opened.ino!==stat.ino||opened.mode!==stat.mode)throw Error('Recovery input switched before read')
    const bytes=readFileSync(fd)
    const after=lstatSync(absolute,{bigint:true})
    if(after.dev!==opened.dev||after.ino!==opened.ino||after.mode!==opened.mode||!after.isFile())throw Error('Recovery input switched during read')
    return {kind:'file',dev:String(opened.dev),ino:String(opened.ino),mode:String(opened.mode),hash:hash(bytes)}
  }finally{closeSync(fd)}
}

/** One path identity for initial and completed facts; case folding is Windows-only. */
export function recoveryPatchSnapshotKey(root:string,path:string,known:Iterable<string>,platform:NodeJS.Platform=process.platform):string {
  const api=platform==='win32'?win32:posix
  const key=api.relative(root,api.resolve(root,path)).replaceAll('\\','/')
  if(!key||key==='..'||key.startsWith('../')||api.isAbsolute(key))throw Error('Recovery snapshot path escaped selected root')
  return [...known].find(candidate=>platform==='win32'?candidate.toLowerCase()===key.toLowerCase():candidate===key)??key
}

/** Bind every unedited input through the same physical reader as the gate.
 * Each edited path is checked separately, including identity and permissions. */
export function captureRecoveryPatchSnapshot(root: string, targets: readonly string[]): RecoveryPatchSnapshot {
  const files = new Map<string, FileFact>()
  for (const raw of targets) {
    const path = recoveryPatchSnapshotKey(root, raw, files.keys())
    files.set(path, recoveryPatchFileFact(root, path))
  }
  const index = recoveryWorkspaceRevision(root, [...files.keys()])
  if (!index) throw Error('Recovery snapshot is unavailable')
  return { index, files }
}

/** Only confirmed writes of this batch may replace original repository facts. */
export function recoveryPatchSnapshotMatches(root:string,initial:RecoveryPatchSnapshot,completed:ReadonlyMap<string,FileFact>):boolean {
  try{
    const current=captureRecoveryPatchSnapshot(root,[...initial.files.keys(),...completed.keys()])
    if(current.index!==initial.index)return false
    const expected=new Map(initial.files)
    for(const [path,fact]of completed)expected.set(recoveryPatchSnapshotKey(root,path,expected.keys()),fact)
    if(current.files.size!==expected.size)return false
    return [...expected].every(([path,fact])=>JSON.stringify(current.files.get(path))===JSON.stringify(fact))
  }catch{return false}
}

/** A foreign post-dispatch observation is never adopted as this patch's effect. */
export function captureCompletedRecoveryPatchFact(root:string,path:string,intended:string,provedHash?:string):FileFact {
  const fact=recoveryPatchFileFact(root,path)
  const intendedHash=hash(intended)
  if(fact.kind!=='file'||fact.hash!==intendedHash||(provedHash!==undefined&&provedHash!==intendedHash))throw Error('Recovery patch postimage is not the proved intended write')
  return fact
}
