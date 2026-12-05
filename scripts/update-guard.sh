# 升级退回（restart-app.sh、restart-server.sh 共用，约定写在 lib/updater.js）：
# 在线升级拉了新代码以后会留一个 update-prev.json。重启后等新版本起来，90 秒内起不来就退回原来的版本
DATA="${CLAWCHAT_DATA:-${CLAWCHAT_HOME:-$HOME/.clawchat}}"
PORT="${CLAWCHAT_PORT:-7317}"
PREV="$DATA/update-prev.json"

field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" "$PREV" | head -1; }

# 等某个提交的 /api/health。升级核对 to，退回后核对 from。
wait_commit() {
  local want="$1"
  printf '%s' "$want" | grep -Eq '^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$' || return 1
  for _ in $(seq 1 "${CLAWCHAT_UPDATE_WAIT:-90}"); do
    curl -fsS -m 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null | "${CLAWCHAT_NODE:-node}" -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const h=JSON.parse(s);process.exit(h.ok===true&&h.commit===process.argv[1]?0:1)}catch{process.exit(1)}})' "$want" && return 0
    sleep 1
  done
  return 1
}

# 等新版本起来：/api/health 报的 commit 是新的那个才算（旧服务可能还没退出）
wait_new_version() {
  local to
  to="$(field to)"
  [ -n "$to" ] || return 0
  wait_commit "$to"
}

# 0 = 不能退回。已跟踪的改动，或 reset --hard 会盖掉的未跟踪/忽略文件，都算。
# 无关的未跟踪文件 reset --hard 会留下，不因此拦住。
rollback_unsafe() {
  local from="$1" tmp p parent tracked
  [ -n "$from" ] || return 0
  tracked="$(git -C "$ROOT" status --porcelain --untracked-files=no 2>/dev/null)" || return 0
  [ -z "$tracked" ] || return 0
  tmp="$(mktemp)"
  if ! git -C "$ROOT" diff --no-renames -z --name-only --diff-filter=A HEAD "$from" >"$tmp" 2>/dev/null; then
    rm -f "$tmp"
    return 0
  fi
  while IFS= read -r -d '' p; do
    [ -n "$p" ] || continue
    case "$p" in
      /*|..|../*|*/..|*/../*) rm -f "$tmp"; return 0 ;;
    esac
    if [ -e "$ROOT/$p" ] || [ -L "$ROOT/$p" ]; then
      if [ -d "$ROOT/$p" ] && [ ! -L "$ROOT/$p" ]; then
        if [ -n "$(git -C "$ROOT" status --porcelain --ignored=matching --untracked-files=all -- "$p" 2>/dev/null)" ] || [ -z "$(git -C "$ROOT" ls-files -- "$p" 2>/dev/null)" ]; then
          rm -f "$tmp"
          return 0
        fi
      else
        rm -f "$tmp"
        return 0
      fi
    fi
    parent="$p"
    while [ "$parent" != "${parent%/*}" ]; do
      parent="${parent%/*}"
      if { [ -e "$ROOT/$parent" ] || [ -L "$ROOT/$parent" ]; } && { [ ! -d "$ROOT/$parent" ] || [ -L "$ROOT/$parent" ]; }; then
        if [ -z "$(git -C "$ROOT" ls-files -- "$parent" 2>/dev/null)" ]; then
          rm -f "$tmp"
          return 0
        fi
      fi
    done
  done < "$tmp"
  rm -f "$tmp"
  return 1
}

# 端口必须确实关闭；健康检查失败不能当成进程已经退出，更不能据此覆盖仍在运行的代码。
rollback_stopped() {
  "${CLAWCHAT_NODE:-node}" -e 'const net=require("net");const s=net.connect({host:"127.0.0.1",port:Number(process.argv[1])});const end=c=>{s.destroy();process.exit(c)};s.once("connect",()=>end(1));s.once("error",e=>end(e.code==="ECONNREFUSED"?0:1));s.setTimeout(1200,()=>end(1));' "$PORT"
}

# 退回原来的版本，并留下记录（服务启动时看到它，会告诉老板）
roll_back() {
  local from to
  from="$(field from)"
  to="$(field to)"
  printf '%s' "$from" | grep -Eq '^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$' || return 1
  printf '%s' "$to" | grep -Eq '^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$' || return 1
  [ "$from" != "$to" ] || return 1
  git -C "$ROOT" merge-base --is-ancestor "$from" "$to" 2>/dev/null || return 1
  rollback_stopped || { echo "[$(date '+%F %T')] 服务端口仍未关闭，未覆盖程序文件"; return 1; }
  # 程序目录已经不是这次升级到的版本（比如有人手动动过）：不自动回退
  [ "$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" = "$(field to)" ] || { echo "[$(date '+%F %T')] 程序目录不是这次升级到的版本，不自动退回"; return 1; }
  echo "[$(date '+%F %T')] 新版本 $(field to) 90 秒内没起来，退回 $from"
  # 已跟踪的改动，或退回会覆盖的未跟踪文件：交给人来处理
  if rollback_unsafe "$from"; then
    echo "[$(date '+%F %T')] 程序目录里有没提交的改动，或退回会覆盖未跟踪文件，不自动退回"
    return 1
  fi
  git -C "$ROOT" reset --hard "$from" || return 1
  mv -f "$PREV" "$DATA/update-rollback.json"
}
