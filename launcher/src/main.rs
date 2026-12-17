use agent_launcher::{Action, Launcher, Resources};
use clap::{Args, Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "agent",
    about = "Agent for Fedora Cloud Base 45",
    arg_required_else_help = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args)]
struct Launch {
    /// Do not open a browser
    #[arg(long)]
    no_open: bool,
}

#[derive(Subcommand)]
enum Command {
    /// Check QEMU, acceleration, and VM state
    Doctor,
    /// Create and start the VM
    Init {
        #[arg(long, default_value_t=Resources::default().cpus)]
        cpus: u16,
        #[arg(long, default_value_t=Resources::default().memory)]
        memory: u32,
        #[arg(long, default_value_t=Resources::default().port)]
        port: u16,
        #[command(flatten)]
        launch: Launch,
    },
    /// Start or resume initial setup
    Start(Launch),
    /// Stop and start the same VM
    Restart(Launch),
    /// Show VM and web service state
    Status,
    /// Show setup and service logs
    Logs,
    /// Power off the VM cleanly
    Stop,
    /// Install the Agent bundled with this executable
    Update {
        /// Only for compatible application updates
        #[arg(long)]
        hot: bool,
    },
    /// Change CPU count, memory (MiB) and optionally the loopback port while stopped
    Resize {
        #[arg(long)]
        cpus: u16,
        #[arg(long)]
        memory: u32,
        #[arg(long)]
        port: Option<u16>,
    },
    /// Copy the stopped VM, including secrets
    Backup,
    /// Restore only if no VM exists
    Restore { backup: String },
    /// Delete this stopped VM and its data
    Destroy {
        /// Confirm permanent deletion
        #[arg(long, required = true)]
        yes: bool,
    },
}

impl Command {
    fn operation(self) -> (Action, bool) {
        let action = match self {
            Self::Init {
                cpus,
                memory,
                port,
                launch,
            } => {
                return (
                    Action::Init(Resources { cpus, memory, port }),
                    !launch.no_open,
                );
            }
            Self::Start(launch) => return (Action::Start, !launch.no_open),
            Self::Restart(launch) => return (Action::Restart, !launch.no_open),
            Self::Doctor => Action::Doctor,
            Self::Status => Action::Status,
            Self::Logs => Action::Logs,
            Self::Stop => Action::Stop,
            Self::Update { hot } => Action::Update { hot },
            Self::Backup => Action::Backup,
            Self::Restore { backup } => Action::Restore(backup),
            Self::Resize { cpus, memory, port } => Action::Resize { cpus, memory, port },
            Self::Destroy { yes: true } => Action::Destroy,
            Self::Destroy { yes: false } => unreachable!("--yes required"),
        };
        (action, false)
    }
}

fn main() -> anyhow::Result<()> {
    let (action, open) = Cli::parse().command.operation();
    Launcher::open()?.run(action, open, &|s| println!("{s}"))
}

#[test]
fn parses_before_host_setup() {
    for args in [
        "destroy",
        "destroy --yes ignored",
        "unknown",
        "update --invalid",
        "restore",
        "init --port 65536",
        "resize --cpus 4 --memory 8192 --port 65536",
    ] {
        assert!(
            Cli::try_parse_from(std::iter::once("agent").chain(args.split_whitespace())).is_err(),
            "{args}"
        );
    }
    assert_eq!(
        Cli::parse_from([
            "agent", "resize", "--cpus", "4", "--memory", "8192", "--port", "18081"
        ])
        .command
        .operation(),
        (
            Action::Resize {
                cpus: 4,
                memory: 8192,
                port: Some(18081)
            },
            false
        )
    );
    assert_eq!(
        Cli::parse_from(["agent", "destroy", "--yes"])
            .command
            .operation(),
        (Action::Destroy, false)
    );
    assert_eq!(
        Cli::parse_from(["agent", "init", "--no-open"])
            .command
            .operation(),
        (Action::Init(Resources::default()), false)
    );
}
