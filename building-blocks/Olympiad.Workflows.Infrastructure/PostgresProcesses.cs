using System.Text.Json;
using Npgsql;
using Olympiad.Persistence.Postgres;
using Olympiad.Workflows.Application;
using Olympiad.Workflows.Domain;

namespace Olympiad.Workflows.Infrastructure;

public sealed class ProcessKeyConflictException() : Exception("The idempotency key belongs to another request.");

public sealed class PostgresProcesses(PostgresStore database, bool separateLargeRequests = false) : IProcessStore
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public Task InitializeAsync(CancellationToken ct)
    {
        using var stream = typeof(PostgresProcesses).Assembly.GetManifestResourceStream(
            "Olympiad.Workflows.Infrastructure.PersistenceSchema.sql")!;
        using var reader = new StreamReader(stream);
        return database.InitializeAsync(reader.ReadToEnd(), ct);
    }

    // Bound writers waiting for durable admission so workers can still borrow connections.
    private readonly SemaphoreSlim admissions = new(Math.Max(1, database.PoolSize - 4));
    private readonly SemaphoreSlim checkpointWrites = new(1, 1);

    // Keep local checkpoint writers from repeatedly invalidating each other's
    // serializable snapshots. PostgreSQL still protects the cross-replica race.
    private async Task<bool> WriteCheckpointAsync(Func<NpgsqlConnection, NpgsqlTransaction, CancellationToken, Task<bool>> write,
        CancellationToken ct)
    {
        await checkpointWrites.WaitAsync(ct);
        try { return await database.RunAsync(write, ct); }
        finally { checkpointWrites.Release(); }
    }

    public async Task<ProcessSnapshot> AcceptAsync(Process process, CancellationToken ct, Action? validateNew = null)
    {
        await admissions.WaitAsync(ct);
        try { return await AcceptLockedAsync(process, ct, validateNew); }
        finally { admissions.Release(); }
    }

    // The unique operation key serializes admission. A fresh statement snapshot sees
    // the winner of ON CONFLICT, and FOR UPDATE protects replay and game binding.
    private Task<ProcessSnapshot> AcceptLockedAsync(Process process, CancellationToken ct, Action? validateNew) =>
        database.RunLockedAsync(async (connection, transaction, token) =>
    {
        var state = process.Snapshot;
        var split = separateLargeRequests && state.Invocation is { Arguments.Length: >= 65536 };
        var metadata = split ? state with { Invocation = null } : state;
        bool inserted;
        await using (var insert = Command(connection, transaction, """
            INSERT INTO processes(id,actor_id,scope,operation_key,fingerprint,snapshot,status,created_at,next_attempt,expected_checkpoint,saved_invocation)
            VALUES(@id,@actor,@scope,@key,@fingerprint,@snapshot,@status,@created,@next,@checkpoint,@invocation)
            ON CONFLICT(actor_id,scope,operation_key) DO NOTHING
            """, ("id",state.Id),("actor",state.ActorId),("scope",state.Scope),("key",state.Key),("fingerprint",state.Fingerprint),
            ("invocation",split ? JsonSerializer.Serialize(state.Invocation,Json) : null),
            ("snapshot",JsonSerializer.Serialize(metadata,Json)),("status",state.Status.ToString()),("created",state.CreatedAt), ("next",state.NextAttempt),("checkpoint",state.Checkpoint)))
            inserted = await insert.ExecuteNonQueryAsync(token) == 1;
        if (inserted)
        {
            validateNew?.Invoke();
            return state;
        }
        await using var read = Command(connection,transaction,"SELECT snapshot,saved_invocation FROM processes WHERE actor_id=@actor AND scope=@scope AND operation_key=@key FOR UPDATE",
            ("actor",state.ActorId),("scope",state.Scope),("key",state.Key));
        var (stored, invocation) = await ReadRequestAsync(read, token);
        if (stored is null) throw new InvalidOperationException("Conflicting command disappeared.");
        if (stored.Fingerprint != state.Fingerprint) throw new ProcessKeyConflictException();
        if (state.GameId is { } gameId && stored.GameId != gameId)
        {
            if (stored.GameId is not null) throw new ProcessKeyConflictException();

            // An exact replay can supply the game for a process saved before it was recorded.
            stored = stored with { GameId = gameId };
            await using var bind = Command(connection, transaction, "UPDATE processes SET snapshot=@snapshot WHERE id=@id",
                ("snapshot", JsonSerializer.Serialize(stored, Json)), ("id", stored.Id));
            await bind.ExecuteNonQueryAsync(token);
        }
        return RestoreRequest(stored, invocation);
    }, ct);

    public async Task<ProcessSnapshot?> FindAsync(string id,string actorId,CancellationToken ct)
    {
        await using var connection=await database.OpenAsync(ct);
        await using var command=Command(connection,null,"SELECT snapshot,saved_invocation FROM processes WHERE id=@id AND (actor_id=@actor OR @actor='*')",("id",id),("actor",actorId));
        var (state, invocation) = await ReadRequestAsync(command, ct);
        return state is null ? null : RestoreRequest(state, invocation);
    }
    public Task<ProcessSnapshot?> ClaimAsync(string? id,string worker,DateTimeOffset now,TimeSpan lease,CancellationToken ct) =>
        database.RunLockedAsync<ProcessSnapshot?>(async (connection,transaction,token) =>
        {
            await using var command=Command(connection,transaction,"""
                SELECT snapshot,saved_invocation FROM processes WHERE (@id IS NULL OR id=@id) AND status NOT IN ('Completed','Failed')
                AND next_attempt<=@now AND (lease_until IS NULL OR lease_until<=@now)
                ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
                """,("id",id),("now",now));
            var (state, invocation) = await ReadRequestAsync(command, token);
            if(state is null) return null;
            var process=Process.Restore(state);
            if(!process.TryClaim(worker,now,lease)) return null;
            await SaveAsync(connection,transaction,process,now,token);
            return RestoreRequest(process.Snapshot, invocation);
        },ct);

    public Task FinishAsync(string id,string worker,Execution execution,DateTimeOffset now,TimeSpan retry,TimeSpan timeout,CancellationToken ct) =>
        FinishCoreAsync(id, worker, execution, now, retry, timeout, false, ct);

    public Task FinishIndependentAsync(string id, string worker, Execution execution, DateTimeOffset now, TimeSpan retry,
        TimeSpan timeout, CancellationToken ct) => FinishCoreAsync(id, worker, execution, now, retry, timeout, true, ct);

    private Task FinishCoreAsync(string id, string worker, Execution execution, DateTimeOffset now, TimeSpan retry,
        TimeSpan timeout, bool independent, CancellationToken ct)
    {
        // A checkpoint can arrive before its process records the resource ID. Preserve
        // serializable isolation on both sides of that handshake, including old writers.
        return independent ? database.RunLockedAsync<bool>(Finish, ct) : WriteCheckpointAsync(Finish, ct);

        async Task<bool> Finish(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken token)
        {
            var process=await LoadOwnedAsync(connection,transaction,id,worker,now,token);
            if(process is null) return false;
            if (independent && process.Snapshot.Checkpoint is not null)
                throw new InvalidOperationException("Checkpoint workflow cannot finish independently.");
            if(execution.Retryable) process.Retry(worker,execution.Error??"DEPENDENCY_UNAVAILABLE",now,retry);
            else if(execution.Result.StatusCode>=400)
                process.Reject(worker,execution.Result,execution.Error??"BUSINESS_REJECTED",execution.Compensate,now);
            else
            {
                var confirmed=false; string? rejected=null;
                if(process.Snapshot.Checkpoint is { } point && execution.Result.ResourceId is { } resource)
                {
                    await using var checkpoint=Command(connection,transaction,"SELECT COALESCE(error,'') FROM process_checkpoints WHERE checkpoint=@point AND resource_id=@resource",("point",point),("resource",resource));
                    var outcome=await checkpoint.ExecuteScalarAsync(token) as string;
                    confirmed=outcome is not null;
                    if(!string.IsNullOrEmpty(outcome)) rejected=outcome;
                }
                if(rejected is not null) process.Reject(worker,Failure(execution.Result.ResourceId!,rejected),rejected,false,now);
                else process.Succeed(worker,execution.Result,confirmed,now,timeout);
            }
            await SaveAsync(connection,transaction,process,now,token); return true;
        }
    }

    public Task CompensatedAsync(string id,string worker,DateTimeOffset now,CancellationToken ct) => database.RunLockedAsync(async (connection,transaction,token) =>
    {
        var process=await LoadOwnedAsync(connection,transaction,id,worker,now,token);
        if(process is null) return false;
        process.Compensated(worker,now); await SaveAsync(connection,transaction,process,now,token); return true;
    },ct);

    public Task ConfirmAsync(string point,string resource,CancellationToken ct) => RecordCheckpointAsync(point,resource,null,ct);
    public async Task ConfirmOperationAsync(string operationId,int version,string point,string resource,CancellationToken ct)
    {
        var process=await FindAsync(operationId,"*",ct);
        if(process is null || process.Version!=version || process.Checkpoint!=point ||
            process.Result?.ResourceId is { } expected && expected!=resource)
            throw new InvalidOperationException("Checkpoint acknowledgement does not match its process and version.");
        await ConfirmAsync(point,resource,ct);
    }
    public Task RejectCheckpointAsync(string point,string resource,string error,CancellationToken ct) => RecordCheckpointAsync(point,resource,error,ct);
    private Task RecordCheckpointAsync(string point,string resource,string? error,CancellationToken ct) => WriteCheckpointAsync(async (connection,transaction,token) =>
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(point); ArgumentException.ThrowIfNullOrWhiteSpace(resource);
        await using(var record=Command(connection,transaction,"INSERT INTO process_checkpoints(checkpoint,resource_id,error) VALUES(@point,@resource,@error) ON CONFLICT DO NOTHING",("point",point),("resource",resource),("error",error)))
            await record.ExecuteNonQueryAsync(token);
        await using(var prior=Command(connection,transaction,"SELECT error FROM process_checkpoints WHERE checkpoint=@point AND resource_id=@resource",("point",point),("resource",resource)))
            error=await prior.ExecuteScalarAsync(token) as string;
        var states=new List<ProcessSnapshot>();
        await using(var read=Command(connection,transaction,"SELECT snapshot FROM processes WHERE expected_checkpoint=@point AND resource_id=@resource AND status NOT IN ('Completed','Failed') FOR UPDATE",("point",point),("resource",resource)))
        await using(var reader=await read.ExecuteReaderAsync(token))
            while(await reader.ReadAsync(token)) states.Add(JsonSerializer.Deserialize<ProcessSnapshot>(reader.GetString(0),Json)!);
        foreach(var state in states)
        {
            var process=Process.Restore(state);
            if(error is null?process.Confirm(point,resource):process.RejectConfirmation(point,resource,error,Failure(resource,error)))
                await SaveAsync(connection,transaction,process,DateTimeOffset.UtcNow,token);
        }
        return true;
    },ct);

    private static async Task<Process?> LoadOwnedAsync(NpgsqlConnection connection,NpgsqlTransaction transaction,string id,string worker,DateTimeOffset now,CancellationToken ct)
    {
        await using var command=Command(connection,transaction,"SELECT snapshot FROM processes WHERE id=@id FOR UPDATE",("id",id));
        var state=await ReadAsync(command,ct);
        return state is not null && state.LeaseToken==worker && state.LeaseUntil>now && state.Status is not (ProcessStatus.Completed or ProcessStatus.Failed) ? Process.Restore(state) : null;
    }
    private static async Task SaveAsync(NpgsqlConnection connection,NpgsqlTransaction transaction,Process process,DateTimeOffset now,CancellationToken ct)
    {
        var s=process.Snapshot;
        await using(var command=Command(connection,transaction,"UPDATE processes SET snapshot=@snapshot,status=@status," +
            "next_attempt=@next,lease_until=@lease,resource_id=@resource," +
            "saved_invocation=CASE WHEN @status IN ('Completed','Failed') THEN NULL ELSE saved_invocation END WHERE id=@id",
            ("id",s.Id),("snapshot",JsonSerializer.Serialize(s,Json)),("status",s.Status.ToString()),("next",s.NextAttempt),("lease",s.LeaseUntil),("resource",s.Result?.ResourceId)))
            await command.ExecuteNonQueryAsync(ct);
        await using var history=Command(connection,transaction,"INSERT INTO process_history(process_id,status,attempt,error,recorded_at) VALUES(@id,@status,@attempt,@error,@now)",
            ("id",s.Id),("status",s.Status.ToString()),("attempt",s.Attempts),("error",s.Error),("now",now));
        await history.ExecuteNonQueryAsync(ct);
    }
    // Lease and checkpoint changes only need metadata. Rehydrate at the store boundary.
    private static async Task<(ProcessSnapshot?, string?)> ReadRequestAsync(NpgsqlCommand command, CancellationToken ct)
    {
        await using var reader = await command.ExecuteReaderAsync(ct);
        if (!await reader.ReadAsync(ct)) return (null, null);
        return (JsonSerializer.Deserialize<ProcessSnapshot>(reader.GetString(0), Json),
            reader.IsDBNull(1) ? null : reader.GetString(1));
    }

    private static ProcessSnapshot RestoreRequest(ProcessSnapshot state, string? invocation) =>
        invocation is null ? state : state with { Invocation = JsonSerializer.Deserialize<Invocation>(invocation, Json) };

    private static async Task<ProcessSnapshot?> ReadAsync(NpgsqlCommand command,CancellationToken ct) =>
        await command.ExecuteScalarAsync(ct) is string json ? JsonSerializer.Deserialize<ProcessSnapshot>(json,Json) : null;
    private static ProcessResult Failure(string resource,string error) => new(422,"application/json",JsonSerializer.SerializeToUtf8Bytes(new {code=error,message=error}),resource);
    private static NpgsqlCommand Command(NpgsqlConnection connection,NpgsqlTransaction? transaction,string sql,params (string Name,object? Value)[] parameters)
    {
        var command=new NpgsqlCommand(sql,connection,transaction);
        foreach(var (name,value) in parameters)
        {
            if(value is null) command.Parameters.Add(new NpgsqlParameter(name,NpgsqlTypes.NpgsqlDbType.Text) { Value=DBNull.Value });
            else command.Parameters.AddWithValue(name,value);
        }
        // A missing timestamp needs its actual PostgreSQL type rather than an unknown text parameter.
        if(command.Parameters.Contains("lease") && command.Parameters["lease"].Value is DBNull) command.Parameters["lease"].NpgsqlDbType=NpgsqlTypes.NpgsqlDbType.TimestampTz;
        return command;
    }
}
