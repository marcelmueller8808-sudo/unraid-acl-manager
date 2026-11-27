#!/bin/bash
# Build the Slackware package for the ACL Manager plugin and update version/MD5 in the .plg.
# Usage: ./build.sh [version]   (default: today's date, e.g. 2026.11.27, suffix a/b/c... if it already exists)
set -euo pipefail
cd "$(dirname "$0")"

NAME=acl.manager
PLG=plugin/$NAME.plg
SRC=source/$NAME

VERSION=${1:-$(date +%Y.%m.%d)}
if [ $# -eq 0 ]; then
  base=$VERSION
  for s in "" a b c d e f g h i j k l m n o p q r s t u v w x y z; do
    VERSION=$base$s
    [ -e "archive/$NAME-$VERSION.txz" ] || break
  done
fi

PKG=archive/$NAME-$VERSION.txz
mkdir -p archive

# syntax check if php is available (locally or via docker)
if command -v php >/dev/null; then
  for f in $(find "$SRC" -name '*.php') "$SRC/usr/local/emhttp/plugins/$NAME/scripts/aclm"; do php -l "$f" >/dev/null; done
fi

find "$SRC" -type d -exec chmod 755 {} +
find "$SRC" -type f -exec chmod 644 {} +
chmod 755 "$SRC/usr/local/emhttp/plugins/$NAME/scripts/"* "$SRC/usr/local/emhttp/plugins/$NAME/event/"*

tar --owner=0 --group=0 --sort=name --mtime="@$(date +%s)" -C "$SRC" -cJf "$PKG" install usr
MD5=$(md5sum "$PKG" | cut -d' ' -f1)

sed -i -E \
  -e "s|(<!ENTITY version +\")[^\"]*\"|\1$VERSION\"|" \
  -e "s|(<!ENTITY md5 +\")[^\"]*\"|\1$MD5\"|" \
  "$PLG"
if ! grep -q "^###$VERSION\$" "$PLG"; then
  sed -i "s|<CHANGES>|<CHANGES>\n###$VERSION\n- Update|" "$PLG"
fi

echo "Built $PKG"
echo "  version: $VERSION"
echo "  md5:     $MD5"
