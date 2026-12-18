import { ReactiveStore } from "@luna/core";
import { LunaSettings, LunaSwitchSetting, LunaTextSetting } from "@luna/ui";
import { debounce } from "@mui/material";
import React from "react";
export const settings = await ReactiveStore.getPluginStorage("api", {
    port: 24123,
    spectrum: true,
    systemAudio: true,
});
export const Settings = () => {
    const [port, setPort] = React.useState(settings.port);
    const [spectrum, setSpectrum] = React.useState(settings.spectrum);
    const [systemAudio, setSystemAudio] = React.useState(settings.systemAudio);
    const debounceValue = React.useMemo(() => {
        return debounce((newPort: number) => {
            if (Number.isNaN(newPort) || newPort < 1 || newPort > 65535) {
                setPort(settings.port);
                return;
            }
            settings.port = newPort;
        }, 500);
    }, [port]);
    return (
        <LunaSettings>
            <LunaTextSetting
                title="API Port"
                desc="The port the API server will listen on (defaults to 24123)"
                value={port}
                type="number"
                onChange={(e) => {
                    setPort(Number(e.target.value));
                    debounceValue(Number(e.target.value));
                }}
            />
            <LunaSwitchSetting
                title="Audio spectrum"
                desc="Publish a live audio spectrum (the `spectrum` field) for visualizers. Turn off to stop listening to the audio. Only works while TIDAL plays in the page, not with its native player."
                value={spectrum}
                onChange={(_, checked) => {
                    setSpectrum(checked);
                    settings.spectrum = checked;
                }}
            />
            <LunaSwitchSetting
                title="Spectrum from system audio"
                desc="When TIDAL plays through its native player and the page has no audio to read, listen to this computer's default output instead. This hears every app playing to that device, not just TIDAL. Needs Audio spectrum on."
                value={systemAudio}
                onChange={(_, checked) => {
                    setSystemAudio(checked);
                    settings.systemAudio = checked;
                }}
            />
        </LunaSettings>
    );
};