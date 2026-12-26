/** Host Git for inspection: pinned installation, never a project PATH lookup. */
import {accessSync,constants,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {basename,delimiter,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';

const startupPath=process.env.PATH??process.env.Path??'';
const startupProgramFiles=process.env.ProgramFiles??'C:\\Program Files';
const startupLocalPrograms=process.env.LOCALAPPDATA?join(process.env.LOCALAPPDATA,'Programs'):null;
const within=(root,path)=>{const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith(`..${sep}`));};
const unescapeMount=value=>value.replace(/\\([0-7]{3})/g,(_,octal)=>String.fromCharCode(parseInt(octal,8)));

/** The deepest mount wins. A read-only bind of a writable filesystem is not immutable. */
export function pathOnReadOnlyMount(path,mountinfo){
  let selected=null;
  for(const line of mountinfo.split('\n')){
    const [record,fs]=line.split(' - ');
    if(!record||!fs)continue;
    const fields=record.split(' '),filesystem=fs.split(' ');
    const mount=unescapeMount(fields[4]??'');
    if(!isAbsolute(mount)||!within(mount,path))continue;
    // Per-mount ro can coexist with writable aliases to the same inodes. Only
    // the filesystem's own read-only state establishes this provenance.
    const superOptions=(filesystem[2]??'').split(',');
    const readOnly=superOptions.includes('ro')&&!superOptions.includes('rw');
    if(!selected||mount.length>selected.mount.length)selected={mount,readOnly};
    else if(mount.length===selected.mount.length)selected.readOnly&&=readOnly;
  }
  return selected?.readOnly===true;
}

/** Kernel-observed filesystem immutability is independent of file owner UID. */
export function isReadOnlyHostMount(path){
  if(process.platform!=='linux')return false;
  try{return pathOnReadOnlyMount(realpathSync.native(path),readFileSync('/proc/self/mountinfo','utf8'));}catch{return false;}
}

function protectedInstallation(path){
  if(isReadOnlyHostMount(path))return true;
  if(process.platform==='win32'){
    return [startupProgramFiles,startupLocalPrograms].filter(Boolean).some(root=>within(resolve(root).toLowerCase(),path.toLowerCase()));
  }
  const owners=new Set([0,process.geteuid?.()]);
  for(let current=path;;current=dirname(current)){
    const info=statSync(current);
    if((info.mode&0o022)!==0||!owners.has(info.uid))return false;
    if(dirname(current)===current)return true;
  }
}

function controlledRoots(cwd){
  let root;
  try{root=realpathSync.native(resolve(cwd));}catch{return [];}
  const roots=[root];
  for(let current=root;;current=dirname(current)){
    if(lstatSync(join(current,'.git'),{throwIfNoEntry:false})){roots.push(current);break;}
    if(dirname(current)===current)break;
  }
  return roots;
}
const stamp=path=>{const s=statSync(path,{bigint:true});return `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.mtimeNs}:${s.ctimeNs}`;};

/** Resolve inspection helpers from operator startup PATH, skipping task and mutable entries. */
export function resolveHostTool(command,cwd,env=process.env){
  if(!['git','rg'].includes(command))throw new Error('Unsupported host inspection helper.');
  const roots=controlledRoots(cwd),name=process.platform==='win32'?`${command}.exe`:command;
  const configured=command==='git'?env.BABEL_GIT_PATH?.trim():undefined;
  const paths=configured?[configured]:startupPath.split(delimiter).filter(isAbsolute).map(dir=>join(dir,name));
  if(!configured){
    paths.push(...(process.platform==='win32'?(command==='git'?[join(startupProgramFiles,'Git','cmd',name),...(startupLocalPrograms?[join(startupLocalPrograms,'Git','cmd',name)]:[])]:[]):['/usr/bin','/usr/local/bin','/opt/homebrew/bin','/opt/local/bin'].map(dir=>join(dir,name))));
  }
  for(const candidate of paths){
    try{
      if(!isAbsolute(candidate))continue;
      const path=realpathSync.native(candidate),info=statSync(path);
      if(!info.isFile()||basename(path).toLowerCase()!==name||roots.some(root=>within(root,path)||within(root,resolve(candidate)))||!protectedInstallation(path))continue;
      accessSync(path,constants.X_OK);
      return Object.freeze({path,identity:stamp(path)});
    }catch{/* unavailable or unsafe candidates are not executable inspection helpers */}
  }
  throw new Error(`A protected host ${command==='git'?'Git':command} installation outside this project is required for inspection.`);
}

export function resolveHostGit(cwd,env=process.env){return resolveHostTool('git',cwd,env);}

/** Recheck the exact executable and its installation immediately before spawn. */
export function assertHostGitCurrent(git){
  if(realpathSync.native(git.path)!==git.path||stamp(git.path)!==git.identity||!protectedInstallation(git.path))throw new Error('Host Git executable identity changed before inspection.');
}
export const assertHostToolCurrent=assertHostGitCurrent;
