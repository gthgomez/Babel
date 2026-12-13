import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';

async function service(entry){
  if(typeof entry!=='string'||!entry)throw new Error('The selected CLI cannot verify project execution trust.');
  return import(pathToFileURL(join(dirname(entry),'config','workspaceTrust.js')).href);
}

/** Bind the native consent identity to the CLI's independently inspected root. */
export async function inspectCliWorkspaceTrust({entry,identity,env}){
  const api=await service(entry);
  const status=api.inspectWorkspaceTrust(identity.root,env);
  if(status.identity.root!==identity.root||status.identity.id!==identity.id)throw new Error('Project identity changed between Desktop and CLI trust inspection.');
  return status;
}

/** A native operator confirmation supplies an exact snapshot, never an ambient grant. */
export async function grantCliWorkspaceTrust({entry,status,env}){
  const api=await service(entry);
  return api.grantWorkspaceTrust(status,env);
}

/** Migrate an existing exact native grant once; a revoked CLI grant stays revoked. */
export async function ensureCliWorkspaceTrust({entry,identity,env}){
  const status=await inspectCliWorkspaceTrust({entry,identity,env});
  if(status.trusted)return status;
  if(status.revision!==null)throw new Error('Project code-execution trust was revoked. Trust the project again before running code.');
  return grantCliWorkspaceTrust({entry,status,env});
}

/** Revocation is shared with CLI invocations and running resident workers. */
export async function revokeCliWorkspaceTrust({entry,root,env}){
  return (await service(entry)).revokeWorkspaceTrust(root,env);
}

/** Older CLI builds must never silently interpret conditional cleanup as ordinary revocation. */
export async function revokeCliWorkspaceTrustIfCurrent({entry,status,env}){
  const api=await service(entry);
  if(typeof api.revokeWorkspaceTrustIfCurrent!=='function')throw new Error('The selected CLI cannot compensate an exact trust grant. Update it before retrying; trust cleanup remains unresolved.');
  return api.revokeWorkspaceTrustIfCurrent(status,env);
}
