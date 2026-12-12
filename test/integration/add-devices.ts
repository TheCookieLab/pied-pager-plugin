/** Child process for the state test: pairs `count` devices into `home` as worker `worker`. */
import { HostState } from "../../core/state";

const [home, worker, count] = process.argv.slice(2);
const state = await HostState.open(home);
for (let index = 0; index < Number(count); index++) {
	state.addDevice({ deviceId: `${worker}-${index}`, name: `Device ${worker}-${index}`, publicKey: "k", pairedAt: new Date().toISOString() });
}
