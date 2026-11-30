const anchor = require("@coral-xyz/anchor");
const BN = require("bn.js");
const { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram } = require("@solana/web3.js");
const { assert } = require("chai");

describe("goal_fund", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.GoalFund;
  const creator = provider.wallet.publicKey;
  const connection = provider.connection;

  function campaignAddress(owner, id) {
    const idBytes = Buffer.from(new BN(id).toArray("le", 8));
    return PublicKey.findProgramAddressSync(
      [Buffer.from("campaign"), owner.toBuffer(), idBytes],
      program.programId
    )[0];
  }

  function contributionAddress(campaign, owner) {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("contribution"), campaign.toBuffer(), owner.toBuffer()],
      program.programId
    )[0];
  }

  async function fund(wallet) {
    const signature = await connection.requestAirdrop(wallet.publicKey, LAMPORTS_PER_SOL);
    await connection.confirmTransaction(signature, "processed");
  }

  it("releases a funded campaign to its creator and prevents overfunding", async () => {
    const backer = Keypair.generate();
    await fund(backer);

    const id = Date.now();
    const goal = 100_000_000;
    const campaign = campaignAddress(creator, id);
    const contribution = contributionAddress(campaign, backer.publicKey);

    await program.methods
      .createCampaign(
        new BN(id),
        new BN(goal),
        new BN(Math.floor(Date.now() / 1000) + 120),
        "Community garden"
      )
      .accounts({
        creator,
        campaign,
        systemProgram: SystemProgram.programId
      })
      .rpc();

    await program.methods
      .contribute(new BN(goal))
      .accounts({ campaign, contribution, contributor: backer.publicKey })
      .signers([backer])
      .rpc();

    const account = await program.account.campaign.fetch(campaign);
    assert.equal(account.raisedLamports.toString(), goal.toString());

    let overfundingRejected = false;
    try {
      await program.methods
        .contribute(new BN(1))
        .accounts({ campaign, contribution, contributor: backer.publicKey })
        .signers([backer])
        .rpc();
    } catch {
      overfundingRejected = true;
    }
    assert.isTrue(overfundingRejected, "a funded campaign must reject extra deposits");

    await program.methods
      .claim()
      .accounts({ campaign, creator })
      .rpc();

    const claimed = await program.account.campaign.fetch(campaign);
    assert.isTrue(claimed.claimed);
  });

  it("returns a contribution after an unsuccessful campaign expires", async () => {
    const backer = Keypair.generate();
    await fund(backer);

    const id = Date.now() + 1;
    const goal = 200_000_000;
    const amount = 50_000_000;
    const deadline = Math.floor(Date.now() / 1000) + 10;
    const campaign = campaignAddress(creator, id);
    const contribution = contributionAddress(campaign, backer.publicKey);

    await program.methods
      .createCampaign(new BN(id), new BN(goal), new BN(deadline), "Open library")
      .accounts({
        creator,
        campaign,
        systemProgram: SystemProgram.programId
      })
      .rpc();

    await program.methods
      .contribute(new BN(amount))
      .accounts({ campaign, contribution, contributor: backer.publicKey })
      .signers([backer])
      .rpc();

    const escrowBeforeRefund = await connection.getBalance(campaign);
    const waitMs = Math.max(0, deadline * 1000 - Date.now() + 8_000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));

    await program.methods
      .refund()
      .accounts({ campaign, contribution, contributor: backer.publicKey })
      .signers([backer])
      .rpc();

    const refunded = await program.account.contribution.fetch(contribution);
    assert.isTrue(refunded.refunded);
    assert.equal(refunded.amount.toString(), amount.toString());
    assert.isBelow(await connection.getBalance(campaign), escrowBeforeRefund);
  });
});

