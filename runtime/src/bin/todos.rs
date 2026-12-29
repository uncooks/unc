use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Args, Parser, Subcommand, ValueEnum};
use serde_json::{json, Value};
use unc_runtime::mcp_cli::{self, Call, CommandError};
use unc_runtime::mcp_proxy::ASSIGNMENT_BYTES;

const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const CHECK_REPLY: &str =
    "End your turn so the reply can arrive; if you have access, check `todos list --status all`.";
const BODY_HELP: &str =
    "Use --content TEXT for inline text. For long or multi-line text, send the body
in one shell call:

todos create --file - <<'EOF'
First line
Second line
EOF

Use --file PATH when the body already exists as a file.";
const FINISH_HELP: &str =
    "Use --content TEXT for inline text. For long or multi-line text, send the body
in one shell call:

todos finish 12 --file - <<'EOF'
Finished the change.
Tests passed.
EOF

Use --file PATH when the body already exists as a file.";

#[derive(Parser)]
#[command(
    about = "Manage todos on this task (defaults to list)",
    after_help = BODY_HELP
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
    /// List todos on the task
    List(List),
    /// Read a todo by ID
    Get {
        #[arg(value_parser = clap::value_parser!(u64).range(1..=MAX_SAFE_INTEGER))]
        id: u64,
        /// Show completion status and resolution without the original body
        #[arg(long)]
        summary: bool,
    },
    /// Create a progress note for yourself
    Create(Body),
    /// Close a progress note, optionally supplying a resolution
    Complete {
        #[command(flatten)]
        completion: Completion,
    },
    /// Assign work to an agent
    Assign(DirectedBody),
    /// Ask an agent a question
    Ask(DirectedBody),
    /// Answer a question addressed to you
    Answer {
        #[arg(value_parser = clap::value_parser!(u64).range(1..=MAX_SAFE_INTEGER))]
        id: u64,
        #[command(flatten)]
        body: Body,
    },
    /// Raise a blocker with the coordinator
    Raise(Body),
    /// Resolve a blocker
    Resolve(Completion),
    /// Finish an assignment
    #[command(after_help = FINISH_HELP)]
    Finish(Completion),
}

#[derive(Args, Default)]
struct List {
    /// Filter by status (default: open)
    #[arg(long)]
    status: Option<Status>,
    /// Page size (default: 50)
    #[arg(long, value_parser = clap::value_parser!(u64).range(1..=200))]
    limit: Option<u64>,
    /// Number of rows to skip (default: 0)
    #[arg(long, value_parser = clap::value_parser!(u64).range(0..=MAX_SAFE_INTEGER))]
    offset: Option<u64>,
    /// Filter to this agent's todos
    #[arg(long)]
    agent: Option<String>,
}

#[derive(Clone, ValueEnum)]
enum Status {
    Open,
    Done,
    All,
}

impl Status {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Done => "done",
            Self::All => "all",
        }
    }
}

#[derive(Args)]
#[group(multiple = false)]
struct Body {
    /// Use inline text for the body
    #[arg(long, value_name = "TEXT", allow_hyphen_values = true)]
    content: Option<String>,
    /// Read an existing UTF-8 file (or - for stdin)
    #[arg(long, value_name = "PATH")]
    file: Option<PathBuf>,
}

impl Body {
    fn read(self) -> Result<Option<String>, CommandError> {
        match self.file {
            Some(path) => mcp_cli::read_body(&path, ASSIGNMENT_BYTES).map(Some),
            None => Ok(self.content),
        }
    }

    fn read_required(self) -> Result<String, CommandError> {
        self.read()?
            .ok_or_else(|| CommandError::Usage("provide a body with --content or --file".into()))
    }
}

#[derive(Args)]
struct DirectedBody {
    agent: String,
    #[command(flatten)]
    body: Body,
    /// Link to an open blocker todo you hold
    #[arg(long, value_name = "ID", value_parser = clap::value_parser!(u64).range(1..=MAX_SAFE_INTEGER))]
    blocker: Option<u64>,
}

impl DirectedBody {
    fn into_arguments(self) -> Result<Value, CommandError> {
        let mut arguments = json!({"agent_id": self.agent, "content": self.body.read_required()?});
        insert(&mut arguments, "parent_id", self.blocker);
        Ok(arguments)
    }
}

#[derive(Args)]
struct Completion {
    #[arg(value_parser = clap::value_parser!(u64).range(1..=MAX_SAFE_INTEGER))]
    id: u64,
    #[command(flatten)]
    body: Body,
    /// Record a related commit
    #[arg(long, value_name = "SHA")]
    commit: Option<String>,
}

impl Completion {
    fn into_call(
        self,
        tool: &'static str,
        field: &'static str,
        required: bool,
    ) -> Result<Call, CommandError> {
        let mut arguments = json!({"id": self.id});
        let body = if required {
            Some(self.body.read_required()?)
        } else {
            self.body.read()?
        };
        insert(&mut arguments, field, body);
        insert(&mut arguments, "commit_sha", self.commit);
        Ok(Call::mutation(tool, arguments, check_todo(self.id)))
    }
}

fn insert(arguments: &mut Value, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        arguments[key] = value.into();
    }
}

fn check_todo(id: u64) -> String {
    format!("Check `todos get {id} --summary`.")
}

fn check_assignment(agent: &str) -> String {
    // Keep an invalid handle from introducing shell syntax into the hint.
    let agent = agent.trim();
    let wire = agent.strip_prefix('@').unwrap_or(agent);
    let agent = if !wire.is_empty() && wire.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        agent
    } else {
        "AGENT"
    };
    format!("Check `todos list --agent {agent} --status all`.")
}

impl Command {
    fn into_call(self) -> Result<Call, CommandError> {
        Ok(match self {
            Self::List(list) => {
                let mut arguments = json!({});
                insert(
                    &mut arguments,
                    "status",
                    list.status.as_ref().map(Status::as_str),
                );
                insert(&mut arguments, "limit", list.limit);
                insert(&mut arguments, "offset", list.offset);
                insert(&mut arguments, "agent_id", list.agent);
                Call::read("list_todos", arguments)
            }
            Self::Get { id, summary } => {
                let mut arguments = json!({"id": id});
                insert(&mut arguments, "summary_only", summary.then_some(true));
                Call::read("get_todo", arguments)
            }
            Self::Create(body) => Call::mutation(
                "create_todo",
                json!({"content": body.read_required()?}),
                "Check `todos list`.",
            ),
            Self::Complete { completion } => {
                completion.into_call("complete_todo", "resolution", false)?
            }
            Self::Assign(body) => {
                let check = check_assignment(&body.agent);
                Call::mutation("assign", body.into_arguments()?, check)
            }
            Self::Ask(body) => Call::mutation("ask_agent", body.into_arguments()?, CHECK_REPLY),
            Self::Answer { id, body } => Call::mutation(
                "answer_question",
                json!({"id": id, "answer": body.read_required()?}),
                check_todo(id),
            ),
            Self::Raise(body) => Call::mutation(
                "raise_blocker",
                json!({"content": body.read_required()?}),
                CHECK_REPLY,
            ),
            Self::Resolve(completion) => {
                completion.into_call("resolve_blocker", "resolution", true)?
            }
            Self::Finish(completion) => {
                completion.into_call("finish_assignment", "outcome", true)?
            }
        })
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => return mcp_cli::parse_exit("todos", error, None),
    };
    mcp_cli::exit(
        "todos",
        mcp_cli::run("todos", cli.url, || {
            cli.command
                .unwrap_or_else(|| Command::List(List::default()))
                .into_call()
        })
        .await,
    )
}
