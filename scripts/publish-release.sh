#!/usr/bin/env bash
set -euo pipefail

version=$1
title=$2
notes=$3
shift 3
tag_ref="refs/tags/$version"

for asset in "$@"; do
  if [[ ! -s "$asset" ]]; then
    echo "发布附件缺失或为空：$asset" >&2
    exit 1
  fi
done

# Annotated tags report both the tag object and its peeled commit.
tag_commit=$(git ls-remote origin "$tag_ref" "$tag_ref^{}" | awk 'NR == 1 { commit = $1 } /\^\{\}$/ { commit = $1 } END { print commit }')
if [[ -z "$tag_commit" ]]; then
  gh api --method POST "repos/$GH_REPO/git/refs" -f "ref=$tag_ref" -f "sha=$GITHUB_SHA" >/dev/null
elif [[ "$tag_commit" != "$GITHUB_SHA" ]]; then
  echo "标签 $version 已指向其他提交，已停止发布。" >&2
  exit 1
fi

latest=false
git fetch --no-tags origin "refs/heads/$GITHUB_REF_NAME"
default_version=$(git show FETCH_HEAD:manifest.json | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).version')
if [[ "$version" == "$default_version" ]]; then latest=true; fi

if release=$(gh release view "$version" --json isDraft,isPrerelease,assets 2>/dev/null); then
  state=$(node -p 'JSON.parse(process.argv[1]).isDraft ? "draft" : "published"' "$release")
  if [[ "$state" == "draft" ]]; then
    gh release upload "$version" "$@" --clobber
    gh release edit "$version" --draft=false --prerelease=false --latest="$latest" --title "$title" --notes-file "$notes"
  else
    node -e 'const path = require("node:path");
      const release = JSON.parse(process.argv[1]);
      if (release.isPrerelease || process.argv.slice(2).some(file =>
        !release.assets.some(asset => asset.name === path.basename(file) && asset.size > 0))) {
        throw new Error("已发布的 Release 状态或附件不完整。");
      }
    ' "$release" "$@"
  fi
else
  gh release create "$version" "$@" --verify-tag --latest="$latest" --title "$title" --notes-file "$notes"
fi
