import { BASE_AGENTS } from './agents.js';
import { tr } from './i18n.js';

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function isBaseFamily(family, agents) {
  return typeof family === 'string' && BASE_AGENTS.includes(family) && !!agents?.[family] && !agents[family].base && !agents[family].remote;
}

export function familyMembersInRoom(room, family, agents) {
  if (!room || !Array.isArray(room.members)) return [];
  return room.members.filter((id) => !agents?.[id]?.remote && (id === family || agents?.[id]?.base === family));
}

function applyRoomRemoval({ room, matched, store, hub, pushJointRoom }) {
  const remain = room.members.filter((id) => !matched.includes(id));
  for (const a of matched) hub.stop(room.id, a);
  const patch = { members: remain };
  if (room.defaultTarget && matched.includes(room.defaultTarget)) patch.defaultTarget = 'last';
  store.updateRoom(room.id, patch);
  if (room.joint?.role === 'host') pushJointRoom?.(room.id);
  return remain;
}

export function removeAgentFromRoom({ room, family, agents, store, hub, isGuest, pushJointRoom, pruneExtraMembers }) {
  if (!isBaseFamily(family, agents)) throw httpError(400, tr('要移除的模型不对'));
  if (!room) throw httpError(404, tr('群聊不存在'));
  if (isGuest?.(room)) throw httpError(400, tr('联合群里不能这样操作'));
  const name = agents[family].name;
  const matched = familyMembersInRoom(room, family, agents);
  if (!matched.length) throw httpError(400, tr('这个聊天里没有 {name}', { name }));
  const remainLocal = room.members.filter((id) => !matched.includes(id) && !agents[id]?.remote);
  if (!remainLocal.length) throw httpError(400, tr('当前聊天里只有 {name}，至少要保留一位成员', { name }));

  const before = Object.keys(agents).join();
  applyRoomRemoval({ room, matched, store, hub, pushJointRoom });
  pruneExtraMembers?.(before);
  hub.emitRooms();
  return { ok: true, family, removed: matched, room: store.getRoom(room.id) };
}

export function removeAgentFromAllRooms({ family, agents, store, hub, isGuest, pushJointRoom, pruneExtraMembers }) {
  if (!isBaseFamily(family, agents)) throw httpError(400, tr('要移除的模型不对'));
  const before = Object.keys(agents).join();
  let updatedRooms = 0;
  let removedCount = 0;
  let skippedSolo = 0;
  let skippedJoint = 0;
  const updatedRoomIds = [];

  for (const room of store.listRooms()) {
    const matched = familyMembersInRoom(room, family, agents);
    if (!matched.length) continue;
    if (isGuest?.(room)) {
      skippedJoint += 1;
      continue;
    }
    const remainLocal = room.members.filter((id) => !matched.includes(id) && !agents[id]?.remote);
    if (!remainLocal.length) {
      skippedSolo += 1;
      continue;
    }
    applyRoomRemoval({ room, matched, store, hub, pushJointRoom });
    updatedRooms += 1;
    removedCount += matched.length;
    updatedRoomIds.push(room.id);
  }

  if (updatedRooms > 0) {
    pruneExtraMembers?.(before);
    hub.emitRooms();
  }
  return { ok: true, family, updatedRooms, removedCount, skippedSolo, skippedJoint, updatedRoomIds };
}
