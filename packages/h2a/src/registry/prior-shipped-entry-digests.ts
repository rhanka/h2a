/**
 * Cryptographic SHA-256 digests of prior published `@sentropic/h2a` and
 * `@sentropic/track` descriptor releases, keyed by digest. A bridge lock
 * pinned to one of these digests may auto-upgrade to the installed
 * release; anything else refuses. This table is h2a-owned data (D3):
 * `cm-injections.ts` registers it, together with the generated
 * `CURRENT_SHIPPED_ENTRY_DIGESTS`, into cluster-mesh at startup through
 * `registerShippedEntryDigests`; cluster-mesh no longer compiles a copy.
 * `scripts/generate-registry-entries.mjs` does not emit this file;
 * `scripts/release.mjs` appends the outgoing release's digests here at
 * every version bump (it used to append them to `bridge-lock.ts`, which
 * now lives in cluster-mesh).
 *
 * Provenance of this first host-side copy: the historical table of
 * upstream `registry/bridge-lock.ts` at `origin/fix/session-open-pid`,
 * which already carries the two published `0.98.13-rc.17` digests
 * (`49cde7a9…` for `sentropic.h2a`, `39c2cd72…` for `sentropic.track`;
 * exact values re-read from the published tag `v0.98.13-rc.17` and
 * recomputed from its `registry/entries.v1.json`). No row carries an
 * unpublished version: `scripts/release.mjs` appends the outgoing
 * release's digests from its published tag at every bump (C3).
 */
export interface PriorShippedEntryDescriptor {
  readonly id: string;
  readonly packageName: string;
  readonly packageVersion: string;
}

export const PRIOR_SHIPPED_ENTRY_DIGESTS: ReadonlyMap<string, PriorShippedEntryDescriptor> = new Map([
  // sentropic.h2a (@sentropic/h2a) historical published digests
  ["e76175d379e697cab47dab7ac5a7039c4c63330ad56b0978d2587fd72374d493", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.22" }],
  ["455883e193531dd5c91444fd4f4a8d71dbe217c7f86675a643eeaaf86bada8ca", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.20" }],
  ["2448529ecf22dd240278867f746b1527a93722a9881272a43e32981fceb5bae7", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.19" }],
  ["5d2a375bb6b57d21d9eda3fb3320f24821c69b7dc53a920e217b9a52171efa2b", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.18" }],
  ["49cde7a98f9ea9bfc58cc1c9cbd8629428f69887672d02ddf559b75763445ef1", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.17" }],
  ["fbd5370463e0ebf5d3fb5626c389b9c9238f366f4ee4eed86f3cc1e6da502d5c", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.16" }],
  ["b9787570b26f60d408cdcbd62f86035ab36b10d7597c87e2ed27ab4542e88507", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.15" }],
  ["e708ecfd4f30a07b64d465dddfa6f2b1049be95778084a8e7cee8ad9fc33d0db", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.14" }],
  ["6033ee0b2e93f8240766cd4099b9c12183571d356e512fa3e1fcb3661420920b", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.13" }],
  ["461c904aeaab70ddeed74239d7f6be54d5de2e2b67d762d4f2f6a43f1f7b8a0a", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.12" }],
  ["184959db45e2fdb3d2c9b4bf44e30e8d70bc99d2c59423d64134dfa4cca70cab", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.10" }],
  ["55b4156c54efdefc8fbebf7835ba9df5658fa6c8111e7b8c6373471716b79374", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.9" }],
  ["e443838da43e8660cbdd6e14a794cc9672ab9ede628945155e4709ce66671f36", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.8" }],
  ["d89a02b19d36f8acc93c9bc424d10f6232955b7d5f3f2f8963e44d5b5c8313eb", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.7" }],
  ["70c8b420801cf3a1c1f1b3ba49cd6086deaa09c73fe29c43a92a00afc8762e84", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.6" }],
  ["fc0c806630ab06122eeb2bf5629d929831914cc3798783dd0ca5b1ba0429979c", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.4" }],
  ["434d9424ff20b6ad28d1e3b5b4a44ff7ce4624516364282b1d3c8fa71c92ee21", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.3" }],
  ["f24f5eff3c66d4fe48818f1c6c9b13a3c3df97fcce8dee9d13ff16b6a4364940", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.2" }],
  ["fd2b8102b51903a3f5a6e0204158c69f1202089ec96202791c00cd027f676e43", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.13-rc.1" }],
  ["4b595bbdcc3371782f79314a356b9176e7e8cc4d4a4b741111c4324b35d5b4aa", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12" }],
  ["e8b544d2c4ffe7116a802185366af4bff4e9085e6986c8e90f328fa28ff351ab", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.41" }],
  ["41487db5ee2c96c217482e59cee365f363fadc2a8a2c43fa6b2edaf61e629b0c", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.40" }],
  ["c3a8db27ba5d46e2a039f056a7b1ce5f1774467e8b4c865f4a2b620f36e18571", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.39" }],
  ["f985956fb9a87f5b614e2d603ac4c91021962c75bf2c1c300b129b547ec24e31", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.38" }],
  ["bc030b63cd1fc95188d6cf0f1d6340fec4a5e589bad78ab64643b1b118c4d786", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.37" }],
  ["d7df234f3f5177495fab3124c8c54c0d6991bf7728eeced225d016ce3550fd6a", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.36" }],
  ["8486d50a49c1674424aab84b0ef612ea00a3820a412756e48b31ef7acff79544", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.35" }],
  ["95d592528f918cce94eb2a9f427e1742893c384d5ba88b2fb83b022af2fd0bae", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.34" }],
  ["b557e17470165544b6d56ce7ea1fed9327653951931f40af3aa6723db76e0be9", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.33" }],
  ["458f22286c386450c3ae4dab9af2a19b4efe0a82ea95c4a45c0cb571d3d148a4", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.32" }],
  ["52a309e9721f8f50539c39c8e397d2d95b186420c0351d48ce1f64c1f89c48da", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.31" }],
  ["2637f9161ad2d7fa17308b59c50a5140dc584a43e1da5ac8957021ffa8482b20", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.30" }],
  ["7ede9de0a9a1761794e41ca8e5a18f6e32f4efca8b980015c06b412a910be934", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.29" }],
  ["9a44f13f794b2153a5512b5f0c7dd7c2ca4c5858950cdbd396f97fb7bc945799", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.28" }],
  ["a94cd4db041df8f3a5548bf8bf50e4622b2321469226e5fb9e3c4db150f56568", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.27" }],
  ["b8e2936971ba703e485f808b1497bccdf96ef7c47c0e052a1afcab5707552164", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.26" }],
  ["dccf0d74b8d8a054436d0536dc29b97b794c0ae864444fea62d186cc5ae67849", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.25" }],
  ["1e277622b7c7aae99474adfffbc6ef82ee8082e37ffdb4da402776918d2007b0", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.24" }],
  ["a346cf7087df9587b78e8890360aadd7aef548d34a2209d7c8ea949e99c02329", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.23" }],
  ["4a87d3406fa55996d151b04b7cda79ed642207f60cd9550953459c647012f6b7", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.22" }],
  ["f8636cd1be6a936500f5a9447d3db86cce40a23cb3d377bbc159ef79ec93ffac", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.21" }],
  ["597cfa206a8892a831877482be8275de484fcf1ed62e5ac00d8d482e927e09ac", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.20" }],
  ["8d63ed0d53820a9e76c9ea8d8be309aafe9a6b31eee5f1e6965abc81213d61b2", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.19" }],
  ["846cc5911ed5603164d7118211b9f2ec3188193b74dd586e7653469ef0484b16", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.18" }],
  ["9cf3cd39819b85ec7370b008a9be224a3142e5ff9e34168f91b60e5591703fa7", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.17" }],
  ["da26ba243f7b38411dead1c712bc76c4dbaa1a096d9bd611732e8d2366765739", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.16" }],
  ["97f7a25370d71039569ec7dd2f2b2a8b5e619c0c70cb8f3bab1d51374c400940", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.15" }],
  ["fff8bc72fb078e5910c3cab1caaeab20a9b6c4cf935f3191a5eb6d0c2ccd19d3", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.14" }],
  ["c11deec7f264cfa34578d74d42fb7a4ff08d58abf8bcbc2a6ddf45f4dd2e07f2", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.13" }],
  ["e39d2f2fc7f5c94278b9bd0a62a8718c01d0dbd595a37a1a7d8fd83a9fddb6e5", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.12" }],
  ["3cd1c2ce6eab74d8986e03c653b1f69d5cba3f685772d16d6715c9111815b6e4", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.11" }],
  ["ed02717f71fd6b196531fa1b7d722559f4eadaa7eec23a27034b4facb3508ab2", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.10" }],
  ["0977d6bff4ce9b744dd49f43ebd573952008ecbd531fd64f0a4e9c5fd76a2929", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.9" }],
  ["bf318a336fe5aa0d32825296f8dea5c17ed88d3c0879e9e6db950ecd04a3f09d", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.5" }],
  ["180328df38615cd822fa9f777c96e7019d32ae8ec17deff9e48d5aef8337fdb5", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.4" }],
  ["4a7f07ef40876663f2b6092133bf3dc686291fbc59fcd4864f33261930582fe4", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.3" }],
  ["bb00a4d5599bc6c79b6a8a6c33a9d63badffe0cc1218d50bcadfb40fba11bf82", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.2" }],
  ["1cab682dd25d6de38ee2110a249922528b02d78acdaa0f7d3c8fceb0dd625093", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.12-rc.1" }],
  ["19ef6ae787924a4965e7fdaf2180fdb174861076cb98c51ae38c30760d12ea92", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11" }],
  ["9451fa7f46bd00d9b19d54459446442003c8d2304461edff7af6ef2384596c76", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11-rc.15" }],
  ["38e1244358ff2f46cdb93bb77bec82649fc09c9486783aa1168d1d90fe9b9558", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11-rc.15" }],
  ["696e69bd40ef48b031945567fe08619aee93bcaf40d797ec6d68ac5c618aa370", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.11-rc.1" }],
  ["a9c5ce69927ced6c122ef6701ef95203b31e5fb4f0e79a22c8319f3546311bfb", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.10" }],
  ["05dbec96687a7591592de3deec3f859cede5aefa9b7b2b6c10cec8b42b94dcc8", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.9" }],
  ["2e6bdcccd6a54ea68297d40e041abd1694e56b9a2a5842f0ab9071f2981b5de9", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.9" }],
  ["55cd0be7e976bb892ad6f9c9ae2e5c35372d2e7cd96f60719914100a3ee85db8", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.8" }],
  ["7cb7fc68b8fa984c4a8022d25ed1932337dc100aa72f6fc27380868bb093226f", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.7" }],
  ["ba7f91bf40ef991c00478a264c90fbba508d93823948634305fb5873cb9843a9", { id: "sentropic.h2a", packageName: "@sentropic/h2a", packageVersion: "0.98.7" }],
  // sentropic.track (@sentropic/track) historical published digests
  ["d835dac18d0c49d87aeb9b8d2f32da7d351162a292ebc97c36ceb492448eb8a4", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.22" }],
  ["b21780e43918979f9ffe13f3e8a45b2c65018ff02e37da13b5d3ebd23f7843c1", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.20" }],
  ["11d282e4101021d7706c143b80b9273412d7a9c215592c6b07fcbc8083227eff", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.19" }],
  ["fca0e452732085a2e5c1aab331c86f14811138a599eec7ad3b945d7d226113be", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.18" }],
  ["39c2cd72f2021b0e3fb01e54d1b617f80fb7c2410c297a5acc4d948c9840621b", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.17" }],
  ["b9009e77bba98088c1c80d7d6700d1a86f685a257a0f6864fa780201346456d0", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.16" }],
  ["9c2bd05a1dc42e388bd14296f3dac48c97431f4fcf42b9563bb80d2f8580c730", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.15" }],
  ["d9dbeda31be4b8086919f9c1a6d3a8fa2d568b95aac2f54a08c4dad53743d6c2", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.14" }],
  ["82716d6e8dc7d3df2a20b652058415a6a877ff2295077de9688b3a49d9be303a", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.13" }],
  ["dde9e6534f43c651a010248341a0b3a0852bd012d0f1a909107d9328b8f2f3c9", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.12" }],
  ["70d681d448b2e8769f533d66a5bc8a97494c19bdbb5c20aee074ef5d7b9fc1b0", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.10" }],
  ["2909b3caa0cb96de21f9dfc2ce438a7148bfa6b7cafb8658551a4afdcb2665e7", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.9" }],
  ["7034514d891e5f93df34b5cbc17f5ba06ba896ca8220eb811afd47283181e522", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.8" }],
  ["8481f3089f77c3b33a7fc7bbcf266a20a5ea5b6a9838de0bfae9fc7852b3df81", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.7" }],
  ["bfc2d73345440c81e12031220f487afda0feb6ef752830f4d99b4f7867e887de", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.6" }],
  ["8147e4876200e0e5808f073779e8a980090cd6f24311d44c82da8b1442ec3143", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.4" }],
  ["696e085a59c420a87360c6b7c7beb5351940802e81fc5e1d412cadff1452d08b", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.3" }],
  ["0112e2d62a5cd572c08066b9efb1c45ed83433ce440abf6424f77ff615246a42", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.2" }],
  ["37feb81ede0c69c04e41af5234d94584ee3caed730032c75034bcebbea48b195", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.13-rc.1" }],
  ["f221de9bed21db5e88419db3a889de576108f2d3f633c744b6ae98817106e545", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12" }],
  ["a173ffa6ee5f8dec1b9dd45f6578f5dc751cf5e92572c443b4f03279d01deadd", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.41" }],
  ["d072f6382c4920e0ee173dc45616d1b15ca95898098bd81a7617d4ee89c355d4", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.40" }],
  ["6e80c4973793620a4318bea53ad8cf462cb9febdeba72f845b552cb91bc4c5df", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.39" }],
  ["b21e1dc28686e005b18145433bba299b33a76c298d357571d9cd329183491ed3", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.38" }],
  ["261b7273bbfda0a316cc4e7d373f99100035b155f4ed0c0d428d418e323a201d", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.37" }],
  ["ef4eb4ebe3d2880b2e6e325b49897b017e0ec619318a3e62cc1f74a94bcb45b7", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.36" }],
  ["07f2d4c251b4ccf51fa8af279bac4e3944369df108c0f48a7097444cdce10c66", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.35" }],
  ["d867a8f5f3ae1a34261055c864695bc874c1f674723c13ff8dfc40eda398e1c3", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.34" }],
  ["198d64b04b764e88b6f5ed7a0e2121a5aea92a6e25bf76e9155340da254d577f", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.33" }],
  ["dfd252eab91ce6cee7d944580f1670c39829b309e984246bee5372fc57f1c61a", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.32" }],
  ["6d560dddd99eb6e77ea4fe22b98881784647f1665da5977aabd89632cd8aa36e", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.31" }],
  ["2cea702561509a49cfa5ed69b6365bd2abe957472e05a0dc6c24d986dc7c74fe", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.30" }],
  ["2ef775447c420eb3671f4541620ea466a849f972fe65c97c0ddf6376de92494a", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.29" }],
  ["360f4b97ce41e73a62fffab4bbdac2a33b54c96f7e3d8a487573c54e2b2cc6b1", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.28" }],
  ["6798ef2092bab69e5a429a489c5d664e36b862619b8b33e98358c188bfe6928d", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.27" }],
  ["d9ab11cf0a03eb1928358e5872841d083f16da02d73b12795facb62272b94649", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.26" }],
  ["215b698b31a36c4caa29077b901f734ae334903a8e9418e4fa606fe4b8f605e7", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.25" }],
  ["9fcc62e7465448381ed0b859c4451effb44a68fd7137d7b0d1c81aa5bb115f1a", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.24" }],
  ["d6a01927d130d4eb354353bea8dd4751f161a0cb19201de843f3918ff27deb01", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.23" }],
  ["e011defb371e3c08b12f7c0aa5c8199fa84f19594e8aef4afe880c3af11a7875", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.22" }],
  ["dc8c3b3e3589eb6124b373a65ca96bf293bf5d53e84117dfbdd6f90fff1cadec", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.21" }],
  ["9c1f69b7ff84b780ccaa8ff71f6a486dfa9fd7fbd2bc9e1324efbe6e5f4795e3", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.20" }],
  ["168ebdd7cf8f710de2407cec0a6bb284e32689c5e8a6689ebc0312505398cbc8", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.19" }],
  ["3659b0b8f1c5a0b1bce83a92fb45c80be41ee65e52393827f7b8d661d648fdfb", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.18" }],
  ["30718f0a4ddedadfd134699fc246f6deead24b1dde53be3383991d3569c6eba0", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.17" }],
  ["5afde02942ac1b0b6d3352f73069303b479961758886e598ffc5b215992aa5a6", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.16" }],
  ["a5cea3d65155a4838cd24d8b15af44c0e11995a610f9052a2c6f64ff53731f9e", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.15" }],
  ["c2e7ac3b6138664c3652dbba310f4c03b5365cf606334e523b1578d679b22304", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.14" }],
  ["21273e43cb94580336eec00ac5695077fbc85859c5005b307c797bcf91b3224f", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.13" }],
  ["af836a649da41fc04b9aba5d9a6d0b0b52c1f33b9744ceccb3912dd908ee9b47", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.12" }],
  ["13296702d9e07f4624bdcb87b0f2b3d3297b2099e44f4416ebae387bd9cea138", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.11" }],
  ["3b46fa9d51d3ff4044c0824bea56cb29c8e17988d57d9c5b0e0844f8039b8272", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.10" }],
  ["1fec063c4d22bba1c7d6e1e546201e52a8a673f1e7dc84cadac9fdeb5407023d", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.9" }],
  ["156f445096bcf69098a6acdc2206839a31c139dcb8f4d723e47802c1b9421af3", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.5" }],
  ["3f842755f2e96fc9aa1eef52950a7a63ddee09c4c925c04887b2f4b12c92d4c6", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.4" }],
  ["e5c59198432c887af6b0883a11e1364c6379aece2729542e31bde235db5151d0", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.3" }],
  ["e6bef3d9055909d173e7cd800b072e16e23744a3fc04367a3ba837729ada8e9f", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.2" }],
  ["1d4aaa64cd2427ab02b2411e96ead36f412ed5b4505e1ce9d4a52d029a1b6e91", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.12-rc.1" }],
  ["32acd594c83516f9bbcf994d6743ae59a484c1c33f2c2f188e888fd1434ab630", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.11" }],
  ["582318b1c07ef35ce52d6f0091e279e1af5e7eee999f6417936852c82149ba8c", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.10" }],
  ["cc4c77e4670fd73211cfccc24134507c190109732278ff15ee24b3f53017eaa1", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.9" }],
  ["46743d065e189b8be17d260ea0daa2dadc819e01755026e279723d6cdaa34955", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.8" }],
  ["43de4a6e80eb6914ea2b559976ac100aa233720fda8208c117e74c0c2abbb324", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.7" }],
  ["98449c959a0bc8cf6e7929f72f8da08dee537348077025440fc4d2d4f331fd78", { id: "sentropic.track", packageName: "@sentropic/track", packageVersion: "0.98.5" }]
]);
