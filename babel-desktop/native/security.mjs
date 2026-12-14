import { isAbsolute } from 'node:path';
import {isPinnedImage,validateSandboxImageReference} from './sandbox-setup.mjs';
export const APP_URL = 'babel://app/index.html';
export const REPOSITORY_URL = 'https://github.com/gthgomez/Babel';
export function isAppUrl(value) { return value === APP_URL; }
export function parsePreferences(value) {
  const clean = input => typeof input === 'string' && input.length < 2048 && !input.includes('\0') && isAbsolute(input) ? input : null;
  let reference=null;
  try{reference=validateSandboxImageReference(value?.sandboxImageReference);}catch{}
  const projectRoot=clean(value?.projectRoot);
  const profileRoot=clean(value?.executionProfileRoot);
  const profileIdentity=typeof value?.executionProfileIdentity==='string'&&/^[a-f0-9]{64}$/.test(value.executionProfileIdentity)?value.executionProfileIdentity:null;
  const profile=projectRoot&&profileRoot===projectRoot&&profileIdentity&&['host_native','safe_repo'].includes(value?.executionProfile)?value.executionProfile:null;
  return {cliEntry:clean(value?.cliEntry),projectRoot,projectCredentialRoot:clean(value?.projectCredentialRoot),
    executionProfile:profile,executionProfileRoot:profile?profileRoot:null,executionProfileIdentity:profile?profileIdentity:null,
    sandboxImage:isPinnedImage(value?.sandboxImage)?value.sandboxImage:null,sandboxImageReference:reference};
}
