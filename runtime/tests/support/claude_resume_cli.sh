#!/bin/bash
# PTY peer for resume tests. Run the actual launch hook as a descendant of
# this process, then stay alive until the supervisor stops the agent.
set -eu
while (( $# )); do
    case "$1" in
        --resume) session=$2; shift ;;
        --settings) settings=$2; shift ;;
    esac
    shift
done
: "${session:?}" "${settings:?}"
[[ "$session" == "${EXPECT_RESUME:-$session}" ]]
perl -MJSON::PP -MCwd=getcwd -0777 -e '
    my ($settings, $session) = @ARGV;
    open my $file, "<", $settings or die $!;
    my $hooks = decode_json(<$file>)->{hooks}{SessionStart} // [];
    die "missing resume hook" if $ENV{EXPECT_RESUME} && !grep { $_->{matcher} eq "resume" } @$hooks;
    my $cwd = getcwd();
    (my $project = $cwd) =~ s{[/._]}{-}g;
    for my $entry (@$hooks) {
        next unless $entry->{matcher} eq "resume";
        open my $hook, "|-", "sh", "-c", $entry->{hooks}[0]{command} or die $!;
        print $hook encode_json({
            hook_event_name => "SessionStart", source => "resume", cwd => $cwd,
            session_id => $ENV{WRONG_SESSION} // $session,
            transcript_path => "$ENV{CLAUDE_CONFIG_DIR}/projects/$project/$session.jsonl"
        });
        close $hook or die "resume hook failed";
    }
' "$settings" "$session"
exec tail -f /dev/null
