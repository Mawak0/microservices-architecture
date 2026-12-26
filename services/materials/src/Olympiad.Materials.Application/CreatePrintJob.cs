using Olympiad.Materials.Domain;

namespace Olympiad.Materials.Application;

public sealed record CreatePrintJobCommand(string GameId, string? TeamId, IReadOnlyList<string> BlankIds, IReadOnlyList<string> TaskIds, string? KitId = null);
// A POST replay represents the original submission, not the current worker lease.
public sealed record PrintJobView(string Id, string GameId, string? TeamId, PrintSnapshot Snapshot,
    PrintStatus Status, string? ArtifactUrl, PrintFailure? Error, IReadOnlyList<ManifestEntry> Manifest)
{
    public static PrintJobView From(PrintJob job, PrintStatus? submitted = null)
    {
        var status = submitted ?? job.Status;
        return new(job.Id, job.GameId, job.TeamId, job.Snapshot, status,
            status == PrintStatus.Completed ? job.ArtifactUrl : null,
            status == PrintStatus.Failed ? job.Error : null, job.Manifest);
    }
}

public sealed class CreatePrintJob(IGameMaterialsGateway games, ITeamAdmissionGateway teams,
    ITaskStatementGateway tasks, ITemplateRepository templates, IMaterialsTransactions transactions)
{
    public async Task<PrintJobView> ExecuteAsync(CommandContext context, CreatePrintJobCommand command, CancellationToken cancellationToken)
    {
        context.Actor.Require(MaterialPermission.Print);
        if (command.KitId is null && command.BlankIds.Count + command.TaskIds.Count == 0 || command.BlankIds.Distinct().Count() != command.BlankIds.Count ||
            command.TaskIds.Distinct().Count() != command.TaskIds.Count)
            throw new DomainException("VALIDATION_ERROR", "Select distinct materials, at least one item.");
        if (command.TeamId is null) context.Actor.Require(MaterialPermission.Issue);
        var scope = CommandReplay.Scope(context, "create-print-job");
        var fingerprint = command.KitId is null
            ? CommandReplay.Fingerprint(command.GameId, command.TeamId, CommandReplay.Fingerprint(command.BlankIds.ToArray()), CommandReplay.Fingerprint(command.TaskIds.ToArray()))
            : CommandReplay.Fingerprint(command.GameId, command.TeamId, command.KitId,
                CommandReplay.Fingerprint(command.BlankIds.ToArray()), CommandReplay.Fingerprint(command.TaskIds.ToArray()));
        var replay = await transactions.ExecuteAsync(async (session, ct) =>
        {
            var prior = await CommandReplay.FindAsync(session, scope, context.IdempotencyKey, fingerprint, ct);
            return prior is null ? null : await RestoreSubmissionAsync(session, prior, ct);
        }, cancellationToken);
        if (replay is not null) return replay;
        var snapshot = await DescribeAsync(command, cancellationToken);
        return await transactions.ExecuteAsync(async (session, ct) =>
        {
            var prior = await CommandReplay.FindAsync(session, scope, context.IdempotencyKey, fingerprint, ct);
            if (prior is not null)
            {
                return await RestoreSubmissionAsync(session, prior, ct);
            }
            // The serializable transaction also fences concurrent requests with different operation keys.
            var job = await session.PrintJobs.FindReusableAsync(command.GameId, command.TeamId, snapshot, ct);
            if (job is null)
            {
                job = new PrintJob(Guid.NewGuid().ToString(), command.GameId, command.TeamId, snapshot);
                await session.PrintJobs.AddAsync(job, ct);
            }
            await session.Idempotency.AddAsync(new(scope, context.IdempotencyKey, fingerprint, [job.Id], job.Status), ct);
            return PrintJobView.From(job);
        }, cancellationToken);
    }

    internal async Task<PrintSnapshot> DescribeAsync(CreatePrintJobCommand command, CancellationToken cancellationToken)
    {
        var game = await games.GetAsync(command.GameId, cancellationToken);
        if (command.TeamId is not null) (await teams.GetAsync(command.TeamId, cancellationToken)).EnsureAdmittedTo(game.Id);
        var blankIds = command.BlankIds;
        var taskCopies = command.TaskIds.ToDictionary(id => id, _ => 1);
        if (command.KitId is { } kitId)
        {
            if (command.BlankIds.Count + command.TaskIds.Count != 0)
                throw new DomainException("VALIDATION_ERROR", "A complete kit cannot be mixed with selected materials.");
            var kit = await transactions.ExecuteAsync(async (session, ct) => await session.Kits.FindAsync(kitId, ct)
                ?? throw new NotFoundException("Kit not found."), cancellationToken);
            if (kit.GameId != game.Id || command.TeamId != kit.TeamId)
                throw new DomainException("MATERIAL_SCOPE_MISMATCH", "The kit belongs to another game or team.");
            blankIds = kit.BlankIds;
            if (!kit.TaskCardsShared && kit.TaskCardCount > 0)
            {
                if (game.Tasks.Count == 0 || kit.TaskCardCount > 10000)
                    throw new DomainException("VALIDATION_ERROR", "The configured task card count cannot be printed.");
                taskCopies = Enumerable.Range(0, kit.TaskCardCount).GroupBy(i => game.Tasks[i % game.Tasks.Count].TaskId)
                    .ToDictionary(group => group.Key, group => group.Count());
            }
        }
        var blanks = await transactions.ExecuteAsync(async (session, ct) =>
        {
            var list = new List<AnswerBlank>();
            foreach (var id in blankIds)
            {
                var blank = await session.Blanks.FindAsync(id, ct) ?? throw new DomainException("MATERIAL_SCOPE_MISMATCH", "A selected blank does not exist.");
                blank.EnsurePrintableIn(game.Id, command.TeamId); list.Add(blank);
            }
            return list;
        }, cancellationToken);
        var printableTasks = new List<PrintableTask>();
        foreach (var (id, copies) in taskCopies)
        {
            var assigned = game.RequirePrintableTask(id);
            printableTasks.Add(new(id, assigned.TaskNumber, await tasks.GetStatementAsync(id, cancellationToken), copies));
        }
        var teamNames = new Dictionary<string, string>();
        foreach (var teamId in blanks.Select(b => b.TeamId).Distinct())
            teamNames[teamId] = (await teams.GetAsync(teamId, cancellationToken)).Name;
        var template = await templates.GetAsync(game.TemplateKey, cancellationToken);
        return new PrintSnapshot(template, game.TemplateParameters, blanks.Select(b => new PrintableBlank(b, teamNames[b.TeamId])), printableTasks);
    }

    private static async Task<PrintJobView> RestoreSubmissionAsync(IMaterialsSession session, IdempotencyRecord prior, CancellationToken cancellationToken)
    {
        var original = await session.PrintJobs.FindAsync(prior.ResourceIds.Single(), cancellationToken) ?? throw new InvalidOperationException("Missing replay print job.");
        // Legacy keys only stored a resource ID and historically replayed Pending.
        return PrintJobView.From(original, prior.SubmittedPrintStatus ?? PrintStatus.Pending);
    }
}
