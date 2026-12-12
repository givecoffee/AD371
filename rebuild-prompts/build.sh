#!/bin/sh
# Renders FirstFrost's docs/REBUILD-PROMPTS.md to site/rebuild-prompts/index.html with pandoc.
# The source lives in the firstfrost repo. Run from this repo's root:
#   sh rebuild-prompts/build.sh [path/to/firstfrost/docs/REBUILD-PROMPTS.md]
set -eu
here=$(dirname "$0")
src=${1:-"$here/../../firstfrost/docs/REBUILD-PROMPTS.md"}
out="$here/../site/rebuild-prompts/index.html"
ff=https://github.com/givecoffee/firstfrost/blob/main/docs
# Point the doc's relative links at GitHub, and the spec link at this site.
body=$(sed -e "s|](AI-DISCLOSURE.md)|]($ff/AI-DISCLOSURE.md)|g" \
           -e "s|](https://givecoffee.github.io/AD371/rebuild-spec/|](../rebuild-spec/|g" \
           -e "s|checked against the code in this repository|checked against the FirstFrost code|" "$src" |
  pandoc --from markdown-smart --to html5)
{
  cat "$here/head.html"
  printf '%s\n' "$body" | awk -v nav="$here/nav.html" '{ print } !done && /<\/h1>/ { while ((getline line < nav) > 0) print line; done = 1 }'
  cat <<TAIL
  <footer><a href="../">AD371 coursework</a> · <a href="../rebuild-spec/">Rebuild spec</a> · <a href="$ff/REBUILD-PROMPTS.md">Source on GitHub</a></footer>
</main>
</body>
</html>
TAIL
} > "$out"
echo "wrote $out"
