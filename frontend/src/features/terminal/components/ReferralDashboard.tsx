import { useState } from 'react';
import { ClipboardCopy, Fingerprint, Users, Lock } from 'lucide-react';
import { REFERRAL_TIERS } from '../data/constants';
import type { InviteCode } from '../types/types';

const ReferralDashboard = () => {
    const [simulatorVol, setSimulatorVol] = useState(10000000); // 10M default
    const protocolFee = 0.0005; // 5 bps
    const inviteCodes: InviteCode[] = [];

    return (
        <div className="page-container-padded">
            <div className="max-w-5xl mx-auto">
                <div className="mb-8 flex justify-between items-end">
                    <div>
                        <h2 className="page-title">The Agency</h2>
                        <p className="page-subtitle max-w-2xl">
                            Build your Squad. Mine access codes. Dominate the volume leaderboards.
                        </p>
                    </div>
                    <div className="px-4 py-2 bg-brand-900/20 border border-border-500/20 text-brand-400 text-sm font-bold">
                        SQUAD TIER: OPERATOR
                    </div>
                </div>

                {/* Mining Progress */}
                <div className="bg-bg-primary border border-border rounded-xl p-8 mb-8 relative overflow-hidden">
                    <div className="absolute top-0 right-0 p-8 opacity-5 pointer-events-none">
                        <Fingerprint className="w-48 h-48" />
                    </div>

                    <div className="relative z-10">
                        <h3 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
                            <Lock className="w-4 h-4 text-brand-500" /> Access Code Mining
                        </h3>

                        <div className="flex justify-between text-sm mb-2 text-text-secondary  ">
                            <span>Current Volume: $840,000</span>
                            <span>Target: $1,000,000</span>
                        </div>

                        <div className="h-4 bg-bg-primary rounded-full overflow-hidden border border-border mb-4">
                            <div className="h-full bg-brand-600 w-[84%]"></div>
                        </div>

                        <p className="text-xs text-text-muted">
                            Generate 1 new invite code for every $1M volume traded by your Squad.
                        </p>
                    </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">

                    {/* Left Col: Invites */}
                    <div className="lg:col-span-2 space-y-8">
                        {/* Invite Codes */}
                        <div className="bg-bg-primary border border-border rounded-xl overflow-hidden">
                            <div className="p-4 border-b border-border flex justify-between items-center bg-bg-input">
                                <h3 className="font-bold text-white flex items-center gap-2">
                                    <Users className="h-4 w-4 text-brand-500" />
                                    Available Assets (Codes)
                                </h3>
                            </div>
                            <div className="p-4 space-y-3">
                                {inviteCodes.length === 0 ? (
                                    <div className="p-6 text-center text-xs text-text-muted">
                                        No invite codes yet.
                                    </div>
                                ) : (
                                    inviteCodes.map((invite, idx) => (
                                        <div key={idx} className="flex items-center justify-between p-4 border border-border   bg-bg-primary hover:border-border-500/30 transition-colors group">
                                            <div className="flex flex-col">
                                                <code className={`  text-sm  ${invite.status === 'used' ? 'text-text-tertiary line-through' : 'text-white'}`}>
                                                    {invite.code}
                                                </code>
                                                <span className=" text-2xs text-text-tertiary mt-1">Generated: {invite.generatedAt}</span>
                                            </div>
                                            {invite.status === 'active' ? (
                                                <button className="text-xs bg-brand-900/20 text-brand-400 hover:bg-brand-500 hover:text-black px-4 py-2 rounded-xl flex items-center gap-2 transition-all font-bold">
                                                    <ClipboardCopy className="h-3 w-3" /> Copy
                                                </button>
                                            ) : (
                                                <span className="text-xs text-gray-700   uppercase border border-border px-3 py-1 rounded">Expired</span>
                                            )}
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>

                        {/* Business Model Calculator */}
                        <div className="bg-gradient-to-br from-dark-900 to-dark-800 border border-border rounded-xl p-6">
                            <div className="mb-6">
                                <h3 className="font-bold text-white mb-1">Squad Kickback Simulator</h3>
                                <p className="text-sm text-text-muted">Projected passive income based on squad volume.</p>
                            </div>

                            <div className="mb-8">
                                <div className="flex justify-between text-xs text-text-secondary mb-2  ">
                                    <span>Squad Volume</span>
                                    <span>${(simulatorVol / 1000000).toFixed(0)}M / month</span>
                                </div>
                                <input
                                    type="range"
                                    min="1000000"
                                    max="200000000"
                                    step="1000000"
                                    value={simulatorVol}
                                    onChange={(e) => setSimulatorVol(Number(e.target.value))}
                                    className="w-full h-2 bg-gray-800   appearance-none cursor-pointer accent-brand-500"
                                />
                            </div>

                            <div className="grid grid-cols-3 gap-4">
                                {REFERRAL_TIERS.map((tier) => {
                                    const monthlyFees = simulatorVol * protocolFee; // Total fees generated
                                    const kickback = monthlyFees * (tier.kickback / 100);
                                    return (
                                        <div key={tier.name} className={`p-4   border ${tier.name === 'SQUAD II' ? 'bg-brand-900/10 border-border-500/50' : 'bg-primary/40 border-border opacity-50'}`}>
                                            <div className={`text-xs font-bold mb-2 ${tier.color}`}>{tier.name}</div>
                                            <div className="text-xl font-bold text-white  ">
                                                ${kickback.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                                            </div>
                                            <div className=" text-2xs text-text-muted mt-1">
                                                / month
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                        </div>
                    </div>

                    {/* Right Col: Tiers */}
                    <div className="space-y-6">
                        <div className="bg-bg-primary border border-border rounded-xl p-6">
                            <h3 className="font-bold text-white mb-6">Clearance Levels</h3>
                            <div className="space-y-6 relative">
                                <div className="absolute left-3.5 top-2 bottom-2 w-0.5 bg-gray-800" />

                                {REFERRAL_TIERS.map((tier, idx) => (
                                    <div key={idx} className="relative flex gap-4 group">
                                        <div className={`w-8 h-8 rounded-full border-2 flex items-center justify-center bg-bg-primary z-10 ${tier.name === 'SQUAD II' ? 'border-brand-500 text-brand-500' :
                                            tier.name === 'SQUAD III' ? 'border-gray-700 text-gray-700' : 'border-border text-text-muted'
                                            }`}>
                                            <span className="text-xs font-bold">{idx + 1}</span>
                                        </div>
                                        <div>
                                            <h4 className={`font-bold text-sm ${tier.color}`}>{tier.name}</h4>
                                            <div className="text-white   text-sm mt-1">{tier.kickback}% Kickback</div>
                                            <div className="text-xs text-text-muted mt-1 mb-2">Req: {tier.minVol} Vol</div>
                                            <div className="flex flex-wrap gap-1">
                                                {tier.perks.map(perk => (
                                                    <span key={perk} className=" text-2xs bg-bg-input px-2 py-0.5 rounded-xl text-text-secondary">
                                                        {perk}
                                                    </span>
                                                ))}
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>);
};

export default ReferralDashboard;
