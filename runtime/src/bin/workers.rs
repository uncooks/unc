use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use serde_json::{json, Value};
use unc_runtime::http_timeouts::MCP_RPC_TIMEOUT;
use unc_runtime::mcp_cli::{self, McpCliError, PROXY_URL_ENV};
use unc_runtime::mcp_proxy::ASSIGNMENT_BYTES;

const WORKERS_FORK_TIMEOUT: Duration = Duration::from_secs(360);
const MAX_SAFE_TODO_ID: u64 = 9_007_199_254_740_991;

#[derive(Parser)]
#[command(
    about = "Coordinate agents on this task (defaults to list)",
    after_help = "Use --file - to read stdin once. Fork waits up to six minutes for the reply; set a longer shell timeout."
)]
struct Cli {
    #[arg(
        long,
        global = true,
        value_name = "URL",
        help = "Override UNC_MCP_PROXY_URL"
    )]
    url: Option<String>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// List agents on the task
    List,
    /// Show one agent
    Get { agent: String },
    /// Add fresh workers, one per body (up to eight)
    Add {
        agent: String,
        #[command(flatten)]
        bodies: Bodies,
    },
    /// Copy an agent's context, one fork per body (up to eight)
    Fork {
        source: String,
        #[command(flatten)]
        bodies: Bodies,
        /// Give the source a separate assignment from a file (or - for stdin)
        #[arg(long, conflicts_with = "source_content", value_name = "PATH")]
        source_file: Option<PathBuf>,
        /// Give the source a separate assignment inline
        #[arg(long, value_name = "TEXT", allow_hyphen_values = true)]
        source_content: Option<String>,
    },
    /// Assign work to an agent
    Assign(DirectedBody),
    /// Ask an agent a question
    Ask(DirectedBody),
    /// Stop a worker
    Stop { agent: String },
}

#[derive(Args)]
#[group(required = true, multiple = false)]
struct Bodies {
    /// Read a body from a UTF-8 file (or - for stdin)
    #[arg(long, value_name = "PATH")]
    file: Vec<PathBuf>,
    /// Use inline text for a body
    #[arg(long, value_name = "TEXT", allow_hyphen_values = true)]
    content: Vec<String>,
}

#[derive(Args)]
struct DirectedBody {
    agent: String,
    #[command(flatten)]
    body: Bodies,
    /// Link to an open blocker todo you hold
    #[arg(long, value_name = "ID", value_parser = clap::value_parser!(u64).range(1..=MAX_SAFE_TODO_ID))]
    blocker: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
enum WorkersError {
    #[error("{0}")]
    Usage(String),
    #[error("{0}")]
    Input(String),
    #[error(transparent)]
    Transport(#[from] McpCliError),
    #[error("{error}\nOutcome unknown. Do not repeat this command right away; it may still go through. {check}")]
    Unknown {
        error: McpCliError,
        check: &'static str,
    },
    #[error("cannot write result: {0}")]
    Output(#[from] io::Error),
}

impl Bodies {
    fn count(&self) -> usize {
        self.file.len() + self.content.len()
    }

    fn stdin_count(&self) -> usize {
        self.file
            .iter()
            .filter(|path| path.as_path() == Path::new("-"))
            .count()
    }

    fn read(
        self,
        min: usize,
        max: usize,
        source_file: Option<&Path>,
    ) -> Result<Vec<String>, WorkersError> {
        if !(min..=max).contains(&self.count()) {
            let message = if min == max {
                "provide exactly one body".to_string()
            } else {
                format!("provide between {min} and {max} bodies")
            };
            return Err(WorkersError::Usage(message));
        }
        let source_stdin = usize::from(source_file == Some(Path::new("-")));
        if self.stdin_count() + source_stdin > 1 {
            return Err(WorkersError::Usage(
                "stdin (-) may be used only once per command".into(),
            ));
        }
        if self.file.is_empty() {
            Ok(self.content)
        } else {
            self.file.iter().map(|path| read_body(path)).collect()
        }
    }
}

fn read_body(path: &Path) -> Result<String, WorkersError> {
    let source = if path == Path::new("-") {
        "stdin".to_string()
    } else {
        format!("file {}", path.display())
    };
    let input_error =
        |error: io::Error| WorkersError::Input(format!("cannot read {source}: {error}"));
    let mut bytes = Vec::new();
    if path == Path::new("-") {
        io::stdin()
            .lock()
            .take((ASSIGNMENT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(input_error)?;
    } else {
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(path)
            .map_err(input_error)?;
        if !file.metadata().map_err(input_error)?.is_file() {
            return Err(WorkersError::Input(format!(
                "{source} is not a regular file"
            )));
        }
        file.take((ASSIGNMENT_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(input_error)?;
    }
    if bytes.len() > ASSIGNMENT_BYTES {
        return Err(WorkersError::Input(format!(
            "{source} exceeds the {ASSIGNMENT_BYTES}-byte limit"
        )));
    }
    String::from_utf8(bytes).map_err(|_| WorkersError::Input(format!("{source} is not UTF-8")))
}

struct Call {
    name: &'static str,
    arguments: Value,
    timeout: Duration,
    check: Option<&'static str>,
}

impl Call {
    fn new(name: &'static str, arguments: Value, check: Option<&'static str>) -> Self {
        Self {
            name,
            arguments,
            timeout: MCP_RPC_TIMEOUT,
            check,
        }
    }
}

impl DirectedBody {
    fn into_arguments(self) -> Result<Value, WorkersError> {
        let content = self.body.read(1, 1, None)?.pop().expect("one body");
        let mut arguments = json!({"agent_id": self.agent, "content": content});
        if let Some(id) = self.blocker {
            arguments["parent_id"] = json!(id);
        }
        Ok(arguments)
    }
}

impl Command {
    fn into_call(self) -> Result<Call, WorkersError> {
        const CHECK_AGENTS: &str = "Check `workers list`.";
        Ok(match self {
            Self::List => Call::new("list_agents", json!({}), None),
            Self::Get { agent } => Call::new("get_agent", json!({"agent_id": agent}), None),
            Self::Stop { agent } => {
                Call::new("stop_agent", json!({"agent_id": agent}), Some(CHECK_AGENTS))
            }
            Self::Add { agent, bodies } => {
                let assignments = bodies.read(1, 8, None)?;
                Call::new(
                    "add_worker",
                    json!({"agent_id": agent, "n": assignments.len(), "assignments": assignments}),
                    Some(CHECK_AGENTS),
                )
            }
            Self::Fork {
                source,
                bodies,
                source_file,
                source_content,
            } => {
                let assignments = bodies.read(1, 8, source_file.as_deref())?;
                let source_assignment = match source_file {
                    Some(path) => Some(read_body(&path)?),
                    None => source_content,
                };
                let mut arguments = json!({"source_agent_id": source, "n": assignments.len(), "assignments": assignments});
                if let Some(content) = source_assignment {
                    arguments["source_assignment"] = json!(content);
                }
                Call {
                    timeout: WORKERS_FORK_TIMEOUT,
                    ..Call::new("fork_agent", arguments, Some(CHECK_AGENTS))
                }
            }
            Self::Assign(body) => Call::new(
                "assign",
                body.into_arguments()?,
                Some("Check `list_todos`."),
            ),
            Self::Ask(body) => Call::new(
                "ask_agent",
                body.into_arguments()?,
                Some("Wait for the answer or check `list_todos` if you have it."),
            ),
        })
    }
}

#[tokio::main]
async fn main() {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) if !error.use_stderr() => {
            if let Err(error) = error.print() {
                eprintln!("workers: {error}");
                std::process::exit(1);
            }
            return;
        }
        Err(error) => {
            eprintln!("workers: {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = run(cli).await {
        eprintln!("workers: {error}");
        std::process::exit(1);
    }
}

async fn run(cli: Cli) -> Result<(), WorkersError> {
    let base = cli
        .url
        .or_else(|| mcp_cli::env_url(&[PROXY_URL_ENV]))
        .ok_or(McpCliError::MissingUrl)?;
    let call = cli.command.unwrap_or(Command::List).into_call()?;
    let text = mcp_cli::call_tool_text_with_timeout(
        &mcp_cli::mcp_endpoint(&base),
        "workers",
        call.name,
        call.arguments,
        call.timeout,
    )
    .await
    .map_err(|error| match call.check {
        Some(check) if error.outcome_unknown() => WorkersError::Unknown { error, check },
        _ => WorkersError::Transport(error),
    })?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(text.as_bytes())?;
    if !text.ends_with('\n') {
        stdout.write_all(b"\n")?;
    }
    stdout.flush()?;
    Ok(())
}
