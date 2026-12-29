use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use clap::error::{ContextKind, ContextValue};
use clap::{Args, Parser, Subcommand};
use serde_json::json;
use unc_runtime::mcp_cli::{self, Call, CommandError};
use unc_runtime::mcp_proxy::ASSIGNMENT_BYTES;

const WORKERS_FORK_TIMEOUT: Duration = Duration::from_secs(360);
const ADD_HELP: &str =
    "Use --content TEXT for inline text. For long or multi-line text, send the body
in one shell call:

workers add AGENT --file - <<'EOF'
First line
Second line
EOF

Only one body may come from stdin. Use --file PATH when the body already exists
as a file.";
const FORK_HELP: &str =
    "Use --content TEXT for inline text. For long or multi-line text, send the body
in one shell call:

workers fork AGENT --file - <<'EOF'
First line
Second line
EOF

Only one body may come from stdin, including the source assignment. Use
--file PATH when the body already exists as a file.

Fork waits up to six minutes for the reply; set a longer shell timeout.";

#[derive(Parser)]
#[command(
    about = "Coordinate agents on this task (defaults to list)",
    after_help = FORK_HELP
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
    #[command(after_help = ADD_HELP)]
    Add {
        agent: String,
        #[command(flatten)]
        bodies: Bodies,
    },
    /// Copy an agent's context, one fork per body (up to eight)
    #[command(after_help = FORK_HELP)]
    Fork {
        source: String,
        #[command(flatten)]
        bodies: Bodies,
        /// Give the source a separate assignment inline
        #[arg(long, value_name = "TEXT", allow_hyphen_values = true)]
        source_content: Option<String>,
        /// Give the source a separate assignment from an existing file (or - for stdin)
        #[arg(long, conflicts_with = "source_content", value_name = "PATH")]
        source_file: Option<PathBuf>,
    },
    /// Stop a worker
    Stop { agent: String },
}

#[derive(Args)]
#[group(required = true, multiple = false)]
struct Bodies {
    /// Use inline text for a body
    #[arg(long, value_name = "TEXT", allow_hyphen_values = true)]
    content: Vec<String>,
    /// Read an existing UTF-8 file (or - for stdin)
    #[arg(long, value_name = "PATH")]
    file: Vec<PathBuf>,
}

impl Bodies {
    fn stdin_count(&self) -> usize {
        self.file
            .iter()
            .filter(|path| path.as_path() == Path::new("-"))
            .count()
    }

    fn read(self, source_file: Option<&Path>) -> Result<Vec<String>, CommandError> {
        if !(1..=8).contains(&(self.file.len() + self.content.len())) {
            return Err(CommandError::Usage(
                "provide between 1 and 8 bodies with --content or --file".into(),
            ));
        }
        let source_stdin = usize::from(source_file == Some(Path::new("-")));
        if self.stdin_count() + source_stdin > 1 {
            return Err(CommandError::Usage(
                "stdin (-) may be used only once per command".into(),
            ));
        }
        if self.file.is_empty() {
            Ok(self.content)
        } else {
            self.file
                .iter()
                .map(|path| mcp_cli::read_body(path, ASSIGNMENT_BYTES))
                .collect()
        }
    }
}

impl Command {
    fn into_call(self) -> Result<Call, CommandError> {
        const CHECK_AGENTS: &str = "Check `workers list`.";
        Ok(match self {
            Self::List => Call::read("list_agents", json!({})),
            Self::Get { agent } => Call::read("get_agent", json!({"agent_id": agent})),
            Self::Stop { agent } => {
                Call::mutation("stop_agent", json!({"agent_id": agent}), CHECK_AGENTS)
            }
            Self::Add { agent, bodies } => {
                let assignments = bodies.read(None)?;
                Call::mutation(
                    "add_worker",
                    json!({"agent_id": agent, "n": assignments.len(), "assignments": assignments}),
                    CHECK_AGENTS,
                )
            }
            Self::Fork {
                source,
                bodies,
                source_file,
                source_content,
            } => {
                let assignments = bodies.read(source_file.as_deref())?;
                let source_assignment = match source_file {
                    Some(path) => Some(mcp_cli::read_body(&path, ASSIGNMENT_BYTES)?),
                    None => source_content,
                };
                let mut arguments = json!({"source_agent_id": source, "n": assignments.len(), "assignments": assignments});
                if let Some(content) = source_assignment {
                    arguments["source_assignment"] = json!(content);
                }
                Call::mutation("fork_agent", arguments, CHECK_AGENTS)
                    .with_timeout(WORKERS_FORK_TIMEOUT)
            }
        })
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => {
            let hint = match error.get(ContextKind::InvalidSubcommand) {
                Some(ContextValue::String(command)) if command == "assign" => {
                    Some("use `todos assign`")
                }
                Some(ContextValue::String(command)) if command == "ask" => Some("use `todos ask`"),
                _ => None,
            };
            return mcp_cli::parse_exit("workers", error, hint);
        }
    };
    mcp_cli::exit(
        "workers",
        mcp_cli::run("workers", cli.url, || {
            cli.command.unwrap_or(Command::List).into_call()
        })
        .await,
    )
}
