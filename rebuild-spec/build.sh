#!/bin/sh
# Renders rebuild-spec/README.md to site/rebuild-spec/index.html with pandoc.
# Run from the repo root: sh rebuild-spec/build.sh
set -eu
here=$(dirname "$0")
out="$here/../site/rebuild-spec/index.html"
body=$(pandoc --from markdown-smart --to html5 --shift-heading-level-by=0 "$here/README.md")
{
  cat "$here/head.html"
  printf '%s\n' "$body" | awk -v nav="$here/nav.html" '{ print } !done && /<\/h1>/ { while ((getline line < nav) > 0) print line; done = 1 }'
  cat <<'TAIL'
  <footer><a href="../">AD371 coursework</a> · <a href="https://github.com/givecoffee/AD371/blob/main/rebuild-spec/README.md">Source on GitHub</a></footer>
</main>
</body>
</html>
TAIL
} > "$out"
echo "wrote $out"
