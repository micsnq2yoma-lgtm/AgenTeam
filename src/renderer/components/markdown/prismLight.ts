/**
 * Curated PrismLight + refractor/core syntax highlighter (ISS-043 Wave 1A).
 *
 * Replaces the full `Prism` + `refractor/all` barrel (290+ languages) with
 * `PrismLight` + `refractor/core` and ~43 common programming, research, markup,
 * and configuration grammars. `PrismLight` shares the exact `refractor/core`
 * singleton, so registering grammars once covers both `SyntaxHighlighter` and
 * incremental `streamingHighlight.ts`.
 */
import { createElement as createSyntaxElement, PrismLight as SyntaxHighlighter } from 'react-syntax-highlighter';
import { refractor } from 'refractor/core';

import bash from 'refractor/bash';
import c from 'refractor/c';
import cpp from 'refractor/cpp';
import csharp from 'refractor/csharp';
import css from 'refractor/css';
import csv from 'refractor/csv';
import dart from 'refractor/dart';
import diff from 'refractor/diff';
import docker from 'refractor/docker';
import git from 'refractor/git';
import go from 'refractor/go';
import graphql from 'refractor/graphql';
import http from 'refractor/http';
import ini from 'refractor/ini';
import java from 'refractor/java';
import javascript from 'refractor/javascript';
import json from 'refractor/json';
import jsx from 'refractor/jsx';
import kotlin from 'refractor/kotlin';
import latex from 'refractor/latex';
import less from 'refractor/less';
import lua from 'refractor/lua';
import makefile from 'refractor/makefile';
import markdown from 'refractor/markdown';
import markup from 'refractor/markup';
import mermaid from 'refractor/mermaid';
import php from 'refractor/php';
import powershell from 'refractor/powershell';
import protobuf from 'refractor/protobuf';
import python from 'refractor/python';
import r from 'refractor/r';
import regex from 'refractor/regex';
import ruby from 'refractor/ruby';
import rust from 'refractor/rust';
import scss from 'refractor/scss';
import shellSession from 'refractor/shell-session';
import sql from 'refractor/sql';
import swift from 'refractor/swift';
import toml from 'refractor/toml';
import tsx from 'refractor/tsx';
import typescript from 'refractor/typescript';
import yaml from 'refractor/yaml';

const CURATED_GRAMMARS = [
  markup,
  css,
  scss,
  less,
  javascript,
  jsx,
  typescript,
  tsx,
  json,
  yaml,
  toml,
  ini,
  markdown,
  bash,
  shellSession,
  powershell,
  python,
  rust,
  go,
  java,
  kotlin,
  swift,
  c,
  cpp,
  csharp,
  ruby,
  php,
  lua,
  dart,
  r,
  latex,
  sql,
  graphql,
  docker,
  makefile,
  diff,
  git,
  http,
  protobuf,
  regex,
  mermaid,
  csv,
];

for (const grammar of CURATED_GRAMMARS) {
  refractor.register(grammar);
}

export { SyntaxHighlighter, createSyntaxElement, refractor };
export type { SyntaxHighlighterProps } from 'react-syntax-highlighter';
