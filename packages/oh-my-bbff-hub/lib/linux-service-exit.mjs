export const linuxManagedRefusalExit=77;
export const linuxManagedRefusal=message=>Object.assign(Error(message??'Unverified systemd Hub handoff'),{code:'LINUX_MANAGED_INSTANCE_UNVERIFIED'});
export const linuxServiceRefusalMessage='Service registration not verified — rerun setup.';
