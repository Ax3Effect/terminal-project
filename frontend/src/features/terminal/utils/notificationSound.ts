const NOTIFICATION_SOUND_URL = '/sounds/notification-tick.mp3';
const USER_GESTURE_EVENTS: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'touchstart'];

let unlockListenersAttached = false;
let baseAudio: HTMLAudioElement | null = null;

const getBaseAudio = (): HTMLAudioElement | null => {
    if (typeof window === 'undefined') {
        return null;
    }

    if (!baseAudio) {
        baseAudio = new Audio(NOTIFICATION_SOUND_URL);
        baseAudio.preload = 'auto';
        baseAudio.volume = 0.45;
    }

    return baseAudio;
};

export const setupNotificationSoundUnlock = () => {
    if (typeof window === 'undefined' || unlockListenersAttached) {
        return;
    }

    unlockListenersAttached = true;

    const unlockAudio = () => {
        const audio = getBaseAudio();
        if (!audio) {
            return;
        }

        audio.load();

        USER_GESTURE_EVENTS.forEach((eventName) => {
            window.removeEventListener(eventName, unlockAudio);
        });
    };

    USER_GESTURE_EVENTS.forEach((eventName) => {
        window.addEventListener(eventName, unlockAudio, { passive: true });
    });
};

export const playNotificationTick = async () => {
    const audio = getBaseAudio();
    if (!audio) {
        return;
    }

    const instance = audio.cloneNode() as HTMLAudioElement;
    instance.volume = audio.volume;
    instance.currentTime = 0;

    try {
        await instance.play();
    } catch {}
};
