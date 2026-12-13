import {projectRelativeEventPath} from './workspace.mjs';

/** One projection after every transport, bound to the admitted run's project. */
export function projectPacketPaths(packet, projectRoot) {
  if(packet?.kind!=='event'||!packet.event||typeof packet.event!=='object')return packet;
  const event=packet.event;
  if(event.type==='file.changed'){
    const item=event.item??{};
    return {...packet,event:{...event,item:{...item,raw_path:item.path,
      path:projectRelativeEventPath(projectRoot,item.path)}}};
  }
  if(['run_complete','turn.completed'].includes(event.type)&&Array.isArray(event.result?.changed_files)){
    const raw=event.result.changed_files;
    const changed=[...new Set(raw.map(value=>projectRelativeEventPath(projectRoot,value)).filter(Boolean))];
    return {...packet,event:{...event,result:{...event.result,raw_changed_files:raw,changed_files:changed}}};
  }
  return packet;
}
