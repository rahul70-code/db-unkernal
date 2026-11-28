#!/bin/sh
# Fetches Redis (built from source), Qdrant, Cassandra and a Java runtime into dev/.servers.
# macOS arm64. Nothing is installed outside this folder.
set -eu
cd "$(dirname "$0")"
mkdir -p .servers && cd .servers

if [ ! -x redis-stable/src/redis-server ]; then
  curl -fsSL https://download.redis.io/redis-stable.tar.gz | tar xz
  make -C redis-stable -j8 BUILD_TLS=no >redis-build.log 2>&1
fi

if [ ! -x qdrant/qdrant ]; then
  mkdir -p qdrant
  curl -fsSL https://github.com/qdrant/qdrant/releases/latest/download/qdrant-aarch64-apple-darwin.tar.gz | tar xz -C qdrant
fi

if [ ! -x jre/Contents/Home/bin/java ]; then
  curl -fsS "https://api.adoptium.net/v3/assets/latest/17/hotspot?os=mac&architecture=aarch64&image_type=jre" >jre.json
  field() { python3 -I -c "import json;print(json.load(open('jre.json'))[0]['binary']['package']['$1'])"; }
  curl -fsSL -o jre.tgz "$(field link)"
  echo "$(field checksum)  jre.tgz" | shasum -a 256 -c -
  mkdir -p jre && tar xzf jre.tgz -C jre --strip-components=1 && rm jre.tgz
fi

if [ ! -x cassandra/bin/cassandra ]; then
  url=https://archive.apache.org/dist/cassandra/5.0.9/apache-cassandra-5.0.9-bin.tar.gz
  curl -fsSL -o c.tgz "$url"
  echo "$(curl -fsSL "$url.sha256" | cut -c1-64)  c.tgz" | shasum -a 256 -c -
  mkdir -p cassandra && tar xzf c.tgz -C cassandra --strip-components=1 && rm c.tgz
fi
echo ready
