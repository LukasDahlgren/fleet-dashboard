# Runs as root inside WSL, fed over stdin by wsl.js. Read-only. Prints tab-separated lines: <kind> <fields…>.
# Root, because only root can see which program owns each port. Command lines are never read: they can hold secrets.
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
tab=$'\t'

echo "os$tab$(. /etc/os-release; echo "$PRETTY_NAME")"
echo "uptime$tab$(cut -d' ' -f1 /proc/uptime)"
awk '/^(MemTotal|MemAvailable):/ { print $1 "\t" $2 }' /proc/meminfo
awk '/^cpu / { for (i = 2; i <= 9; i++) all += $i; print "cpu\t" all "\t" $5 + $6; exit }' /proc/stat
echo "disk$tab$(df -kP / | awk 'NR == 2 { print $3 }')"
systemctl --failed --no-legend --plain 2>/dev/null | awk '{ print "failed\t" $1 }'

listeners=$(ss -H -tlnp)
while IFS= read -r line; do [ -n "$line" ] && echo "listen$tab$line"; done <<< "$listeners"
for pid in $(grep -o 'pid=[0-9]*' <<< "$listeners" | cut -d= -f2 | sort -un); do
  echo "proc$tab$pid$tab$(readlink "/proc/$pid/exe")$tab$(readlink "/proc/$pid/cwd")"
done

if command -v docker >/dev/null; then
  # Asked first, because any docker command would start a stopped engine through its socket.
  if systemctl is-active --quiet docker; then
    echo "docker${tab}running"
    timeout 4 docker ps -a --format 'container\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.Label "com.docker.compose.project"}}'
    timeout 4 docker images --format 'image\t{{.Repository}}:{{.Tag}}\t{{.Size}}'
  else
    echo "docker${tab}stopped"
  fi
fi
echo end
