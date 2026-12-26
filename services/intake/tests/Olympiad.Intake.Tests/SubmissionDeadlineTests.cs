using Olympiad.Intake.Application;
using Olympiad.Intake.Domain;
using Olympiad.Intake.Infrastructure.Persistence;
using Xunit;
namespace Olympiad.Intake.Tests;
public sealed class SubmissionDeadlineTests
{
    [Fact]
    public async Task FinalizerMustNotAcceptWhenDeadlinePassesBeforeTransactionBegins()
    {
        var db=new PostgresDatabase(TestDatabase.For("audit-current-"+Guid.NewGuid())); await db.InitializeAsync();
        var start=DateTimeOffset.Parse("2026-10-14T00:00:00Z");
        var dependencies=new Dependencies(start);
        var pending=new PendingSubmission("audit-receipt", new("blank","game","team","task","1"),
            new byte[]{1,2,3},"image/png",new("accept","key","body"),"worker",start.AddSeconds(30));
        await db.ExecuteAsync(async (tx,ct)=>{
            await tx.Sessions.SaveAsync(IntakeSession.Open(dependencies.Profile,1,start),ct);
            await tx.Submissions.AddAsync(pending,ct);return true;
        },default);
        var delayed=new DelayedStore(db,()=>dependencies.Value=start.AddSeconds(2));
        var handler=new SubmissionFinalizer(delayed,dependencies,dependencies,dependencies,dependencies);
        var failure=await Assert.ThrowsAsync<IntakeException>(()=>handler.ExecuteAsync(pending,default));
        Assert.Equal(IntakeError.IntakeClosed,failure.Error);
        Assert.Empty((await new GetIntakeSession(db).ExecuteAsync("game",default)).ReceiptIds);
    }
    private sealed class DelayedStore(IIntakeUnitOfWork inner,Action wait):IIntakeUnitOfWork
    {public Task<T> ExecuteAsync<T>(Func<IIntakeTransaction,CancellationToken,Task<T>> action,CancellationToken ct)
        {wait();return inner.ExecuteAsync(action,ct);}}
    private sealed class Dependencies(DateTimeOffset start):IAdmissionGateway,ITeamAdmissionGateway,IClock,IImageStorage
    {
        public DateTimeOffset Value=start;
        public Admission Profile=new("game",1,"running",start.AddSeconds(1),false);
        public ValueTask<DateTimeOffset> NowAsync(CancellationToken ct)=>ValueTask.FromResult(Value);
        Task<Admission> IAdmissionGateway.GetAsync(string id,CancellationToken ct)=>Task.FromResult(Profile);
        Task<TeamAdmission> ITeamAdmissionGateway.GetAsync(string id,CancellationToken ct)=>Task.FromResult(new TeamAdmission("team","game",true));
        public Task<string> SaveAsync(string receiptId,string blankId,ReadOnlyMemory<byte> bytes,string type,CancellationToken ct)=>Task.FromResult("image://"+receiptId);
    }
}
