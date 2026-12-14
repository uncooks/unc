// Generated into provider hooks by the unc runtime (see
// command_guardrail_js.rs). Plain functions only: the same source runs as a
// CommonJS Node script (Claude PreToolUse hook) and inside an ESM opencode
// plugin.
//
// uncGuardrailDenials(script, rules) returns one entry per matched rule,
// [{ message, excerpt }], for every word the shell grammar makes a command
// name. A command name is checked against each rule's canonical command with
// the portable boundary rule: the raw text at that word equals the command or
// continues with a character outside the token grammar. Words the grammar
// makes data (assignments and array literals, for/select headers, case words
// and patterns, function names, arithmetic, [[ ]], here-strings, quoted
// heredoc bodies, comments) are never checked. Wrapper commands (nohup,
// time, coproc) are checked themselves, then the word they run is checked. Command substitution, backticks
// and process substitution are analysed as full command lists wherever they
// execute. Syntax this scanner does not classify is allowed; the provider's
// native deny rule stays the enforcement.
function uncGuardrailDenials(script, rules) {
  const TOKEN_CHAR = /[A-Za-z0-9_./:@%+=,-]/;
  const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
  const KEEP_COMMAND_POSITION = new Set([
    "if",
    "then",
    "elif",
    "else",
    "while",
    "until",
    "do",
    "!",
    "{",
  ]);
  // Commands that run the next word as a command. They are checked against
  // the rules themselves, then keep command position.
  const WRAPPERS = new Set(["nohup", "time", "coproc"]);
  const CLOSERS = new Set(["fi", "done", "}", "esac"]);
  const n = script.length;
  const hits = [];
  const open = [];

  function isBlank(ch) {
    return ch === " " || ch === "\t";
  }
  function isMeta(ch) {
    return (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "<" ||
      ch === ">" ||
      ch === "(" ||
      ch === ")"
    );
  }
  function skipBlanks(i) {
    for (;;) {
      if (i < n && isBlank(script[i])) i += 1;
      else if (script[i] === "\\" && script[i + 1] === "\n") i += 2;
      else return i;
    }
  }

  function checkCommand(start) {
    for (const rule of rules) {
      const prefix = rule.command;
      if (!script.startsWith(prefix, start)) continue;
      const next = script[start + prefix.length];
      if (next === undefined || !TOKEN_CHAR.test(next)) {
        const hit = { message: rule.message, start, end: -1 };
        hits.push(hit);
        open.push(hit);
      }
    }
  }
  function closeCommands(end) {
    while (open.length > 0) open.pop().end = end;
  }

  // Quoting and expansions. Each returns the index just past the construct.
  function scanSingle(i) {
    const close = script.indexOf("'", i);
    return close === -1 ? n : close + 1;
  }
  function scanAnsiC(i) {
    while (i < n && script[i] !== "'") i += script[i] === "\\" ? 2 : 1;
    return Math.min(i + 1, n);
  }
  function scanDollar(i) {
    // script[i] === "$"
    if (script[i + 1] === "(" && script[i + 2] === "(") return scanArith(i + 3);
    if (script[i + 1] === "(") return parseList(i + 2, ")");
    if (script[i + 1] === "{") return scanBraceParam(i + 2);
    return i + 1;
  }
  function scanDouble(i) {
    while (i < n) {
      const ch = script[i];
      if (ch === "\\") i += 2;
      else if (ch === '"') return i + 1;
      else if (ch === "$") i = scanDollar(i);
      else if (ch === "`") i = parseList(i + 1, "`");
      else i += 1;
    }
    return n;
  }
  function scanBraceParam(i) {
    let depth = 0;
    while (i < n) {
      const ch = script[i];
      if (ch === "\\") i += 2;
      else if (ch === "'") i = scanSingle(i + 1);
      else if (ch === '"') i = scanDouble(i + 1);
      else if (ch === "`") i = parseList(i + 1, "`");
      else if (ch === "$") i = scanDollar(i);
      else if (ch === "{") {
        depth += 1;
        i += 1;
      } else if (ch === "}") {
        if (depth === 0) return i + 1;
        depth -= 1;
        i += 1;
      } else i += 1;
    }
    return n;
  }
  // Arithmetic body after "((" or "$((": data, scanned for substitutions.
  function scanArith(i) {
    let depth = 0;
    while (i < n) {
      const ch = script[i];
      if (ch === "\\") i += 2;
      else if (ch === "'") i = scanSingle(i + 1);
      else if (ch === '"') i = scanDouble(i + 1);
      else if (ch === "`") i = parseList(i + 1, "`");
      else if (ch === "$" && script[i + 1] === "(" && script[i + 2] !== "(")
        i = parseList(i + 2, ")");
      else if (ch === "$" && script[i + 1] === "{") i = scanBraceParam(i + 2);
      else if (ch === "(") {
        depth += 1;
        i += 1;
      } else if (ch === ")") {
        if (depth === 0) return script[i + 1] === ")" ? i + 2 : i + 1;
        depth -= 1;
        i += 1;
      } else i += 1;
    }
    return n;
  }
  // A parenthesised data group (array literal, extglob, stray group): words
  // until the matching ")", scanned for substitutions only.
  function scanDataGroup(i) {
    while (i < n) {
      i = skipBlanks(i);
      const ch = script[i];
      if (ch === undefined) return n;
      if (ch === ")") return i + 1;
      if (ch === "\n") i += 1;
      else if (ch === "#") i = skipComment(i);
      else if (ch === "(") i = scanDataGroup(i + 1);
      else if (ch === "<" || ch === ">") {
        i = script[i + 1] === "(" ? parseList(i + 2, ")") : i + 1;
      } else if (isMeta(ch)) i += 1;
      else i = lexWord(i).end;
    }
    return n;
  }
  function skipComment(i) {
    const nl = script.indexOf("\n", i);
    return nl === -1 ? n : nl;
  }

  // One shell word starting at i. Substitutions inside it are analysed.
  function lexWord(i) {
    const start = i;
    while (i < n) {
      const ch = script[i];
      if (ch === "\\") i += 2;
      else if (ch === "'") i = scanSingle(i + 1);
      else if (ch === "$" && script[i + 1] === "'") i = scanAnsiC(i + 2);
      else if (ch === '"') i = scanDouble(i + 1);
      else if (ch === "`") i = parseList(i + 1, "`");
      else if (ch === "$") i = scanDollar(i);
      else if (ch === "(") {
        const sofar = script.slice(start, i);
        if (ASSIGNMENT.test(sofar) && sofar.endsWith("=")) i = scanDataGroup(i + 1);
        else if (sofar.length > 0 && "@!+*?".includes(sofar[sofar.length - 1]))
          i = scanDataGroup(i + 1);
        else break;
      } else if (isMeta(ch)) break;
      else i += 1;
    }
    return { start, end: Math.min(i, n), raw: script.slice(start, Math.min(i, n)) };
  }

  // Heredoc bodies start after the newline that ends their command line.
  function readHeredocs(i, pending) {
    for (const doc of pending) {
      while (i < n) {
        let lineEnd = script.indexOf("\n", i);
        if (lineEnd === -1) lineEnd = n;
        let line = script.slice(i, lineEnd);
        if (doc.stripTabs) line = line.replace(/^\t+/, "");
        if (line === doc.delimiter) {
          i = Math.min(lineEnd + 1, n);
          break;
        }
        if (!doc.quoted) scanHeredocLine(i, lineEnd);
        i = Math.min(lineEnd + 1, n);
      }
    }
    return i;
  }
  function scanHeredocLine(i, end) {
    while (i < end) {
      const ch = script[i];
      if (ch === "\\") i += 2;
      else if (ch === "`") i = parseList(i + 1, "`");
      else if (ch === "$") i = scanDollar(i);
      else i += 1;
    }
  }

  // Command list from i until `term` (")" or "`") or the end of input.
  // Returns the index just past the terminator.
  function parseList(i, term) {
    let state = "command";
    let afterTime = false;
    // for/select header progress: "name", "afterName" (`in` or `do` may
    // follow), "words" (the in-list, all data) and "sep" (after `;`, a
    // newline or `((…))`, where `do` opens the body).
    let forStage = "name";
    let skipWord = false;
    let heredocNext = null;
    let pendingHeredocs = [];
    const cases = [];

    function toCommand() {
      closeCommands(i);
      state = "command";
      afterTime = false;
    }

    while (i < n) {
      i = skipBlanks(i);
      if (i >= n) break;
      const ch = script[i];
      const two = script.slice(i, i + 2);
      const three = script.slice(i, i + 3);

      if (term === "`" && ch === "`") {
        closeCommands(i);
        return i + 1;
      }
      if (ch === ")" && state !== "casePattern" && state !== "cond") {
        if (term === ")") {
          closeCommands(i);
          return i + 1;
        }
        i += 1;
        continue;
      }
      if (ch === "#" && state !== "cond") {
        i = skipComment(i);
        continue;
      }
      if (ch === "\n") {
        if (state === "args" || state === "command") toCommand();
        if (state === "forHeader" && forStage === "words") forStage = "sep";
        i += 1;
        if (pendingHeredocs.length > 0) {
          i = readHeredocs(i, pendingHeredocs);
          pendingHeredocs = [];
        }
        continue;
      }
      if (state === "cond") {
        if (
          ch === "(" ||
          ch === ")" ||
          ch === "&" ||
          ch === "|" ||
          ch === "<" ||
          ch === ">" ||
          ch === ";"
        ) {
          i += 1;
          continue;
        }
        const word = lexWord(i);
        i = word.end > i ? word.end : i + 1;
        if (word.raw === "]]") state = "args";
        continue;
      }
      if (three === ";;&" || two === ";;" || two === ";&") {
        closeCommands(i);
        i += three === ";;&" ? 3 : 2;
        if (cases.length > 0) state = "casePattern";
        else toCommand();
        continue;
      }
      if (ch === ";" || ch === "&" || ch === "|") {
        const op = two === "&&" || two === "||" || two === "|&" ? two : ch;
        if (two === "&>") {
          i += script[i + 2] === ">" ? 3 : 2;
          skipWord = true;
          continue;
        }
        closeCommands(i);
        i += op.length;
        if (state === "forHeader" && op === ";") forStage = "sep";
        if (
          state === "casePattern" ||
          state === "forHeader" ||
          state === "caseWord" ||
          state === "caseIn"
        )
          continue;
        toCommand();
        continue;
      }
      if (ch === "<" || ch === ">") {
        if (script[i + 1] === "(") {
          i = parseList(i + 2, ")");
          continue;
        }
        if (three === "<<<") {
          i += 3;
          skipWord = true;
          continue;
        }
        if (two === "<<") {
          const stripTabs = script[i + 2] === "-";
          i += stripTabs ? 3 : 2;
          heredocNext = { stripTabs };
          continue;
        }
        i += 1;
        while (script[i] === ">" || script[i] === "&" || script[i] === "|") i += 1;
        skipWord = true;
        continue;
      }
      if (ch === "(") {
        if (state === "command" && script[i + 1] === "(") {
          i = scanArith(i + 2);
          state = "args";
          continue;
        }
        if (state === "forHeader" && script[i + 1] === "(") {
          i = scanArith(i + 2);
          forStage = "sep";
          continue;
        }
        if (state === "command") {
          i = parseList(i + 1, ")");
          state = "args";
          continue;
        }
        if (state === "casePattern") {
          i += 1;
          continue;
        }
        i = scanDataGroup(i + 1);
        continue;
      }

      // A word.
      const word = lexWord(i);
      if (word.end === i) {
        i += 1;
        continue;
      }
      i = word.end;
      if (/^[0-9]+$/.test(word.raw) && (script[i] === "<" || script[i] === ">")) continue;
      if (heredocNext) {
        pendingHeredocs.push({
          delimiter: word.raw.replace(/["'\\]/g, ""),
          quoted: /["'\\]/.test(word.raw),
          stripTabs: heredocNext.stripTabs,
        });
        heredocNext = null;
        continue;
      }
      if (skipWord) {
        skipWord = false;
        continue;
      }
      const raw = word.raw;
      switch (state) {
        case "forHeader":
          // `do` is reserved only where the grammar allows the body to start:
          // right after the name, or after the list's terminator. Inside the
          // in-list it is data, like every other word there.
          if (forStage === "name") forStage = "afterName";
          else if (forStage === "afterName" && raw === "in") forStage = "words";
          else if ((forStage === "afterName" || forStage === "sep") && raw === "do") {
            state = "command";
          }
          continue;
        case "caseWord":
          state = "caseIn";
          continue;
        case "caseIn":
          if (raw === "in") state = "casePattern";
          continue;
        case "casePattern":
          if (raw === "esac") {
            cases.pop();
            state = "args";
          } else if (raw.endsWith(")")) {
            state = "command";
          } else {
            const close = skipBlanks(i);
            if (script[close] === ")") {
              i = close + 1;
              state = "command";
            }
          }
          continue;
        case "funcName": {
          const open = skipBlanks(i);
          if (script[open] === "(") {
            const close = skipBlanks(open + 1);
            if (script[close] === ")") i = close + 1;
          }
          state = "command";
          continue;
        }
        case "coproc": {
          if (
            KEEP_COMMAND_POSITION.has(raw) ||
            raw === "for" ||
            raw === "select" ||
            raw === "case" ||
            raw === "[[" ||
            raw === "function"
          ) {
            state = "command";
            break;
          }
          const next = skipBlanks(i);
          const nextCh = script[next];
          if (nextCh === "(" || (nextCh === "{" && (next + 1 >= n || isMeta(script[next + 1])))) {
            state = "command";
            continue;
          }
          state = "command";
          break;
        }
        case "args":
          continue;
        default:
          break;
      }

      // Command position.
      if (ASSIGNMENT.test(raw)) continue;
      if (afterTime && raw.startsWith("-")) continue;
      afterTime = false;
      if (WRAPPERS.has(raw)) checkCommand(word.start);
      if (raw === "time") {
        afterTime = true;
        continue;
      }
      if (raw === "nohup" || KEEP_COMMAND_POSITION.has(raw)) continue;
      if (CLOSERS.has(raw)) {
        if (raw === "esac") cases.pop();
        state = "args";
        continue;
      }
      if (raw === "for" || raw === "select") {
        state = "forHeader";
        forStage = "name";
        continue;
      }
      if (raw === "case") {
        cases.push(true);
        state = "caseWord";
        continue;
      }
      if (raw === "function") {
        state = "funcName";
        continue;
      }
      if (raw === "coproc") {
        state = "coproc";
        continue;
      }
      if (raw === "[[") {
        state = "cond";
        continue;
      }
      // `name ()` defines a function; the name does not run.
      const open = skipBlanks(i);
      if (script[open] === "(") {
        const close = skipBlanks(open + 1);
        if (script[close] === ")") {
          i = close + 1;
          state = "command";
          continue;
        }
      }
      checkCommand(word.start);
      state = "args";
    }
    closeCommands(n);
    return n;
  }

  parseList(0, null);
  const seen = new Set();
  const denials = [];
  for (const hit of hits) {
    if (seen.has(hit.message)) continue;
    seen.add(hit.message);
    const end = hit.end < 0 ? n : hit.end;
    let excerpt = script
      .slice(hit.start, end)
      .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ")
      .trim();
    if (excerpt.length > 200) excerpt = excerpt.slice(0, 199) + "\u2026";
    denials.push({ message: hit.message, excerpt });
  }
  return denials;
}
