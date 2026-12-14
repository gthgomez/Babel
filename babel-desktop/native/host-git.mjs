import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// One implementation ships with the CLI. Development uses its source module;
// packaged Desktop uses its bundled copy, never a module from the project.
const source=process.resourcesPath
  ?pathToFileURL(join(process.resourcesPath,'babel-runtime','cli','dist','authority','hostGit.mjs')).href
  :new URL('../../babel-cli/src/authority/hostGit.mjs',import.meta.url).href;
const {resolveHostGit,assertHostGitCurrent}=await import(source);
export {resolveHostGit,assertHostGitCurrent};
