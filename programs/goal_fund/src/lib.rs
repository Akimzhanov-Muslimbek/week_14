use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};

declare_id!("4fPDpkTLwLxdbYLqP9W5KrZWomtYuYVE6byR49LkcQEf");

const MAX_NAME_BYTES: usize = 48;

#[program]
pub mod goal_fund {
    use super::*;

    pub fn create_campaign(
        ctx: Context<CreateCampaign>,
        campaign_id: u64,
        goal_lamports: u64,
        deadline: i64,
        name: String,
    ) -> Result<()> {
        require!(goal_lamports > 0, GoalFundError::InvalidGoal);
        require!(
            deadline > Clock::get()?.unix_timestamp,
            GoalFundError::InvalidDeadline
        );
        require!(
            !name.trim().is_empty() && name.as_bytes().len() <= MAX_NAME_BYTES,
            GoalFundError::InvalidName
        );

        let campaign = &mut ctx.accounts.campaign;
        campaign.creator = ctx.accounts.creator.key();
        campaign.campaign_id = campaign_id;
        campaign.goal_lamports = goal_lamports;
        campaign.raised_lamports = 0;
        campaign.deadline = deadline;
        campaign.claimed = false;
        campaign.bump = ctx.bumps.campaign;
        campaign.name = name;

        Ok(())
    }

    pub fn contribute(ctx: Context<Contribute>, amount: u64) -> Result<()> {
        require!(amount > 0, GoalFundError::ZeroAmount);

        let now = Clock::get()?.unix_timestamp;
        let campaign = &ctx.accounts.campaign;
        require!(now < campaign.deadline, GoalFundError::CampaignEnded);
        require!(!campaign.claimed, GoalFundError::CampaignClosed);
        require!(
            campaign.raised_lamports < campaign.goal_lamports,
            GoalFundError::CampaignFunded
        );
        let remaining = campaign.goal_lamports - campaign.raised_lamports;
        require!(amount <= remaining, GoalFundError::ExceedsRemainingGoal);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.contributor.to_account_info(),
                    to: ctx.accounts.campaign.to_account_info(),
                },
            ),
            amount,
        )?;

        let campaign_key = ctx.accounts.campaign.key();
        let contributor_key = ctx.accounts.contributor.key();
        let contribution = &mut ctx.accounts.contribution;
        if contribution.contributor == Pubkey::default() {
            contribution.campaign = campaign_key;
            contribution.contributor = contributor_key;
            contribution.amount = 0;
            contribution.refunded = false;
            contribution.bump = ctx.bumps.contribution;
        } else {
            require_keys_eq!(
                contribution.campaign,
                campaign_key,
                GoalFundError::InvalidContribution
            );
            require_keys_eq!(
                contribution.contributor,
                contributor_key,
                GoalFundError::InvalidContribution
            );
            require!(!contribution.refunded, GoalFundError::ContributionRefunded);
        }

        contribution.amount = contribution
            .amount
            .checked_add(amount)
            .ok_or(GoalFundError::ArithmeticOverflow)?;
        let campaign = &mut ctx.accounts.campaign;
        campaign.raised_lamports = campaign
            .raised_lamports
            .checked_add(amount)
            .ok_or(GoalFundError::ArithmeticOverflow)?;

        Ok(())
    }

    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let campaign = &ctx.accounts.campaign;
        require!(!campaign.claimed, GoalFundError::CampaignClosed);
        require!(
            campaign.raised_lamports >= campaign.goal_lamports,
            GoalFundError::GoalNotReached
        );

        let amount = campaign.raised_lamports;
        move_campaign_lamports(
            &ctx.accounts.campaign.to_account_info(),
            &ctx.accounts.creator.to_account_info(),
            amount,
        )?;
        ctx.accounts.campaign.claimed = true;

        Ok(())
    }

    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let campaign = &ctx.accounts.campaign;
        require!(
            Clock::get()?.unix_timestamp >= campaign.deadline,
            GoalFundError::CampaignStillActive
        );
        require!(
            campaign.raised_lamports < campaign.goal_lamports,
            GoalFundError::GoalReached
        );

        let contribution = &ctx.accounts.contribution;
        require!(
            contribution.amount > 0,
            GoalFundError::NoContribution
        );
        require!(!contribution.refunded, GoalFundError::ContributionRefunded);

        let amount = contribution.amount;
        move_campaign_lamports(
            &ctx.accounts.campaign.to_account_info(),
            &ctx.accounts.contributor.to_account_info(),
            amount,
        )?;
        ctx.accounts.contribution.refunded = true;

        Ok(())
    }
}

fn move_campaign_lamports(
    campaign: &AccountInfo,
    recipient: &AccountInfo,
    amount: u64,
) -> Result<()> {
    let remaining = campaign
        .lamports()
        .checked_sub(amount)
        .ok_or(GoalFundError::InsufficientEscrow)?;
    let rent_floor = Rent::get()?.minimum_balance(campaign.data_len());
    require!(remaining >= rent_floor, GoalFundError::InsufficientEscrow);

    let recipient_balance = recipient
        .lamports()
        .checked_add(amount)
        .ok_or(GoalFundError::ArithmeticOverflow)?;
    **campaign.try_borrow_mut_lamports()? = remaining;
    **recipient.try_borrow_mut_lamports()? = recipient_balance;

    Ok(())
}

#[derive(Accounts)]
#[instruction(campaign_id: u64)]
pub struct CreateCampaign<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        init,
        payer = creator,
        space = Campaign::SPACE,
        seeds = [
            b"campaign",
            creator.key().as_ref(),
            &campaign_id.to_le_bytes()
        ],
        bump
    )]
    pub campaign: Account<'info, Campaign>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Contribute<'info> {
    #[account(
        mut,
        seeds = [
            b"campaign",
            campaign.creator.as_ref(),
            &campaign.campaign_id.to_le_bytes()
        ],
        bump = campaign.bump
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(
        init_if_needed,
        payer = contributor,
        space = Contribution::SPACE,
        seeds = [b"contribution", campaign.key().as_ref(), contributor.key().as_ref()],
        bump
    )]
    pub contribution: Account<'info, Contribution>,
    #[account(mut)]
    pub contributor: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(
        mut,
        seeds = [
            b"campaign",
            campaign.creator.as_ref(),
            &campaign.campaign_id.to_le_bytes()
        ],
        bump = campaign.bump,
        has_one = creator
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(mut)]
    pub creator: Signer<'info>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(
        mut,
        seeds = [
            b"campaign",
            campaign.creator.as_ref(),
            &campaign.campaign_id.to_le_bytes()
        ],
        bump = campaign.bump
    )]
    pub campaign: Account<'info, Campaign>,
    #[account(
        mut,
        seeds = [b"contribution", campaign.key().as_ref(), contributor.key().as_ref()],
        bump = contribution.bump,
        has_one = campaign,
        has_one = contributor
    )]
    pub contribution: Account<'info, Contribution>,
    #[account(mut)]
    pub contributor: Signer<'info>,
}

#[account]
pub struct Campaign {
    pub creator: Pubkey,
    pub campaign_id: u64,
    pub goal_lamports: u64,
    pub raised_lamports: u64,
    pub deadline: i64,
    pub claimed: bool,
    pub bump: u8,
    pub name: String,
}

impl Campaign {
    pub const SPACE: usize = 8 + 32 + 8 + 8 + 8 + 8 + 1 + 1 + 4 + MAX_NAME_BYTES;
}

#[account]
pub struct Contribution {
    pub campaign: Pubkey,
    pub contributor: Pubkey,
    pub amount: u64,
    pub refunded: bool,
    pub bump: u8,
}

impl Contribution {
    pub const SPACE: usize = 8 + 32 + 32 + 8 + 1 + 1;
}

#[error_code]
pub enum GoalFundError {
    #[msg("The funding target must be greater than zero.")]
    InvalidGoal,
    #[msg("The deadline must be in the future.")]
    InvalidDeadline,
    #[msg("The campaign name must contain 1 to 48 UTF-8 bytes.")]
    InvalidName,
    #[msg("The contribution amount must be greater than zero.")]
    ZeroAmount,
    #[msg("The campaign deadline has passed.")]
    CampaignEnded,
    #[msg("This campaign has already been closed.")]
    CampaignClosed,
    #[msg("The campaign has already reached its funding target.")]
    CampaignFunded,
    #[msg("The contribution exceeds the remaining amount needed.")]
    ExceedsRemainingGoal,
    #[msg("The funding target has not been reached.")]
    GoalNotReached,
    #[msg("The campaign has reached its funding target.")]
    GoalReached,
    #[msg("The campaign is still active.")]
    CampaignStillActive,
    #[msg("The contributor has no refundable contribution.")]
    NoContribution,
    #[msg("This contribution has already been refunded.")]
    ContributionRefunded,
    #[msg("The contribution account does not match this wallet and campaign.")]
    InvalidContribution,
    #[msg("The campaign escrow does not contain enough withdrawable SOL.")]
    InsufficientEscrow,
    #[msg("The arithmetic operation overflowed.")]
    ArithmeticOverflow,
}

