import React, { useEffect, useRef, useState, useCallback } from 'react';
import { 
    Activity, Wand2, Palette, Camera, Video, Settings, 
    MonitorPlay, Download, Trash2, Undo2, MousePointer2, Swords, Crosshair 
} from 'lucide-react';
import * as mpHands from '@mediapipe/hands';

const Hands = mpHands.Hands || (window as any).Hands;


// --- Types ---
type Landmark = { x: number; y: number; z: number };
type Point = { x: number; y: number };
type TrailPoint = Point & { age: number };
type Stroke = { points: Point[]; color: string; size: number };

// --- Constants ---
const FINGER_TIPS = [4, 8, 12, 16, 20]; // Thumb, Index, Middle, Ring, Pinky
const COLORS = ['#ff0055', '#00ffaa', '#00aaff', '#ffaa00', '#aa00ff']; // Neon colors for fingers



export default function App() {
    // --- React State ---
    const [isLoaded, setIsLoaded] = useState(false);
    const [isTracking, setIsTracking] = useState(false);
    const [isRecording, setIsRecording] = useState(false);
    const [fps, setFps] = useState(0);
    const [handsDetected, setHandsDetected] = useState(0);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
    const [selectedCamera, setSelectedCamera] = useState<string>('');

    // --- UI State (Mirrored to Ref for render loop) ---
    const [uiState, setUiState] = useState({
        showStrings: true,
        showTrails: false,
        showDrawing: false,
        showLandmarks: false,
        showClaws: false,
        showSpiderman: false,
        brushColor: '#00ffaa',
        brushSize: 5,
        stringThickness: 3,
    });

    // --- Refs ---
    const videoRef = useRef<HTMLVideoElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const handsModelRef = useRef<any>(null);
    
    // Loops and Media
    const detectAnimationRef = useRef<number>(0);
    const renderAnimationRef = useRef<number>(0);
    const streamRef = useRef<MediaStream | null>(null);
    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const recordedChunksRef = useRef<Blob[]>([]);

    // Data for Rendering Loop
    const stateRef = useRef({
        ...uiState,
        latestResults: null as any,
        smoothedLandmarks: [] as Landmark[][],
        trails: Array(2).fill(null).map(() => Array(5).fill(null).map(() => [] as TrailPoint[])),
        drawingPaths: [] as Stroke[],
        currentPath: [] as Point[],
        isPinching: false,
        lastRenderTime: performance.now(),
        frameCount: 0,
        isTracking: false,
        lastVideoTime: -1,
    });

    // Sync UI state to ref for the 60fps loop
    useEffect(() => {
        stateRef.current = { ...stateRef.current, ...uiState };
    }, [uiState]);

    // --- Initialization: MediaPipe & Cameras ---
    useEffect(() => {
        let isMounted = true;
        const init = async () => {
            try {
                if (!isMounted) return;

                const hands = new Hands({
                    locateFile: (file: string) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`
                });

                hands.setOptions({
                    maxNumHands: 2,
                    modelComplexity: 1, // 1 is accurate and smooth
                    minDetectionConfidence: 0.6,
                    minTrackingConfidence: 0.6,
                    selfieMode: true // Auto-mirrors tracking coordinates
                });

                hands.onResults((results: any) => {
                    stateRef.current.latestResults = results;
                    setHandsDetected(results.multiHandLandmarks?.length || 0);
                });

                handsModelRef.current = hands;
                setIsLoaded(true);

                // Request camera permission explicitly first to unlock device labels
                try {
                    const tempStream = await navigator.mediaDevices.getUserMedia({ video: true });
                    const activeTrack = tempStream.getVideoTracks()[0];
                    const defaultDeviceId = activeTrack.getSettings().deviceId;
                    
                    // Stop the temp stream; the startCamera effect will restart it with correct resolution
                    tempStream.getTracks().forEach(t => t.stop());

                    // Now enumerate devices (labels and IDs will be populated)
                    const devices = await navigator.mediaDevices.enumerateDevices();
                    const videoDevices = devices.filter(d => d.kind === 'videoinput');
                    setCameras(videoDevices);
                    
                    if (defaultDeviceId) {
                        setSelectedCamera(defaultDeviceId);
                    } else if (videoDevices.length > 0) {
                        setSelectedCamera(videoDevices[0].deviceId);
                    }
                } catch (camErr) {
                    console.error("Camera permission denied:", camErr);
                    alert("Please allow camera access for hand tracking to work.");
                }

            } catch (err) {
                console.error("Initialization error:", err);
            }
        };
        init();
        return () => { isMounted = false; };
    }, []);

    // --- Camera Control ---
    const startCamera = useCallback(async () => {
        if (!selectedCamera) return;
        
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(t => t.stop());
        }

        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { deviceId: { exact: selectedCamera }, width: { ideal: 1280 }, height: { ideal: 720 } }
            });
            streamRef.current = stream;
            
            if (videoRef.current) {
                videoRef.current.srcObject = stream;
                await videoRef.current.play();
                setIsTracking(true);
                stateRef.current.isTracking = true;
                startLoops();
            }
        } catch (err) {
            console.error("Camera access denied:", err);
            alert("Could not access camera. Please check permissions.");
        }
    }, [selectedCamera]);

    const stopCamera = useCallback(() => {
        setIsTracking(false);
        stateRef.current.isTracking = false;
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(t => t.stop());
        }
        cancelAnimationFrame(detectAnimationRef.current);
        cancelAnimationFrame(renderAnimationRef.current);
    }, []);

    // Restart camera if selected camera changes
    useEffect(() => {
        if (isLoaded && selectedCamera) {
            startCamera();
        }
        return () => stopCamera();
    }, [selectedCamera, isLoaded, startCamera, stopCamera]);


    // --- Engine Loops ---
    const startLoops = () => {
        cancelAnimationFrame(detectAnimationRef.current);
        cancelAnimationFrame(renderAnimationRef.current);
        detectLoop();
        renderLoop();
    };

    // Loop 1: Detection (Runs as fast as MediaPipe can process)
    const detectLoop = async () => {
        if (!stateRef.current.isTracking) return;
        
        const video = videoRef.current;
        if (video && video.readyState >= 2 && handsModelRef.current) {
            // Only send new frames to avoid queuing and crashing the model
            if (video.currentTime !== stateRef.current.lastVideoTime) {
                stateRef.current.lastVideoTime = video.currentTime;
                try {
                    await handsModelRef.current.send({ image: video });
                } catch (e) {
                    console.error("Detection error", e);
                }
            }
        }
        detectAnimationRef.current = requestAnimationFrame(detectLoop);
    };

    // Loop 2: Rendering (Target 60 FPS, decoupled from tracking)
    const renderLoop = () => {
        const now = performance.now();
        const delta = now - stateRef.current.lastRenderTime;
        
        // FPS Calc
        stateRef.current.frameCount++;
        if (delta >= 1000) {
            setFps(Math.round((stateRef.current.frameCount * 1000) / delta));
            stateRef.current.frameCount = 0;
            stateRef.current.lastRenderTime = now;
        }

        drawFrame();
        renderAnimationRef.current = requestAnimationFrame(renderLoop);
    };

    // --- Rendering Pipeline ---
    const drawFrame = () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas) return;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        // Resize canvas to match video natively
        if (canvas.width !== video.videoWidth) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
        }
        const { width, height } = canvas;
        if (width === 0) return;

        // 1. Draw Video (Mirrored)
        ctx.save();
        ctx.scale(-1, 1);
        ctx.translate(-width, 0);
        ctx.drawImage(video, 0, 0, width, height);
        ctx.restore();

        const results = stateRef.current.latestResults;
        const state = stateRef.current;

        // Process Landmarks if available
        if (results && results.multiHandLandmarks) {
            // Apply Smoothing (Exponential Moving Average)
            const smoothed = state.smoothedLandmarks;
            const smoothAlpha = 0.4; // 0.0 to 1.0 (lower is smoother)

            // Remove ghost hands if a hand leaves the frame
            if (smoothed.length > results.multiHandLandmarks.length) {
                smoothed.length = results.multiHandLandmarks.length;
            }

            results.multiHandLandmarks.forEach((landmarks: Landmark[], index: number) => {
                if (!smoothed[index]) smoothed[index] = landmarks.map(l => ({ ...l }));
                else {
                    landmarks.forEach((landmark, i) => {
                        const dx = landmark.x - smoothed[index][i].x;
                        const dy = landmark.y - smoothed[index][i].y;
                        const dist = Math.sqrt(dx * dx + dy * dy);

                        // Fast movement/Tracking loss reset threshold
                        if (dist > 0.15) {
                            smoothed[index][i] = { ...landmark };
                        } else {
                            smoothed[index][i].x += dx * smoothAlpha;
                            smoothed[index][i].y += dy * smoothAlpha;
                            smoothed[index][i].z += (landmark.z - smoothed[index][i].z) * smoothAlpha;
                        }
                    });
                }
            });

            // Handle Features
            if (state.showLandmarks) drawLandmarks(ctx, smoothed, width, height);
            if (state.showStrings) drawStrings(ctx, results, smoothed, width, height);
            if (state.showTrails) updateAndDrawTrails(ctx, smoothed, width, height);
            if (state.showDrawing) handleAirDrawing(ctx, smoothed, width, height);
            if (state.showClaws) drawClaws(ctx, smoothed, width, height, state);
            if (state.showSpiderman) drawSpidermanWeb(ctx, smoothed, width, height, state);
        }

        // Draw existing paths regardless of current tracking
        if (state.showDrawing) renderDrawingPaths(ctx);
    };

    // --- Feature Implementations ---

    const drawLandmarks = (ctx: CanvasRenderingContext2D, smoothed: Landmark[][], width: number, height: number) => {
        ctx.fillStyle = 'white';
        smoothed.forEach(hand => {
            hand.forEach(point => {
                ctx.beginPath();
                ctx.arc(point.x * width, point.y * height, 3, 0, 2 * Math.PI);
                ctx.fill();
            });
        });
    };

    const drawStrings = (ctx: CanvasRenderingContext2D, results: any, smoothed: Landmark[][], width: number, height: number) => {
        if (smoothed.length < 2) return; // Need 2 hands

        // Try to identify Left and Right
        let leftIdx = results.multiHandedness.findIndex((h: any) => h.label === 'Left');
        let rightIdx = results.multiHandedness.findIndex((h: any) => h.label === 'Right');
        
        // Fallback if misclassified
        if (leftIdx === rightIdx || leftIdx === -1 || rightIdx === -1) {
            leftIdx = 0; rightIdx = 1;
        }

        if (smoothed[leftIdx] && smoothed[rightIdx]) {
            FINGER_TIPS.forEach((tipIdx, i) => {
                const p1 = smoothed[leftIdx][tipIdx];
                const p2 = smoothed[rightIdx][tipIdx];
                const color = COLORS[i];

                ctx.beginPath();
                ctx.moveTo(p1.x * width, p1.y * height);
                
                // Calculate realistic sag based on distance
                const midX = (p1.x + p2.x) / 2 * width;
                const distance = Math.abs(p1.x - p2.x) * width;
                const sag = Math.min(150, distance * 0.2);
                const midY = ((p1.y + p2.y) / 2 * height) + sag;
                
                ctx.quadraticCurveTo(midX, midY, p2.x * width, p2.y * height);

                ctx.strokeStyle = color;
                ctx.lineWidth = stateRef.current.stringThickness;
                ctx.lineCap = 'round';
                
                // Glow effect
                ctx.shadowBlur = 20;
                ctx.shadowColor = color;
                ctx.stroke();

                // Reset shadow for performance
                ctx.shadowBlur = 0;
            });
        }
    };

    const updateAndDrawTrails = (ctx: CanvasRenderingContext2D, smoothed: Landmark[][], width: number, height: number) => {
        const MAX_TRAIL_AGE = 30; // Frames

        smoothed.forEach((hand, handIdx) => {
            if (handIdx > 1) return; // Limit to 2 hands for trails array

            FINGER_TIPS.forEach((tipIdx, i) => {
                const point = hand[tipIdx];
                const color = COLORS[i];
                const trail = stateRef.current.trails[handIdx][i];

                // Add new point
                trail.unshift({ x: point.x * width, y: point.y * height, age: 0 });

                // Age and filter
                for (let j = trail.length - 1; j >= 0; j--) {
                    trail[j].age++;
                    if (trail[j].age > MAX_TRAIL_AGE) trail.splice(j, 1);
                }

                // Draw trail
                if (trail.length > 1) {
                    ctx.beginPath();
                    ctx.moveTo(trail[0].x, trail[0].y);
                    for (let j = 1; j < trail.length; j++) {
                        // Curved path for smooth trails
                        const xc = (trail[j].x + trail[j - 1].x) / 2;
                        const yc = (trail[j].y + trail[j - 1].y) / 2;
                        ctx.quadraticCurveTo(trail[j - 1].x, trail[j - 1].y, xc, yc);
                    }
                    
                    ctx.lineJoin = 'round';
                    ctx.lineCap = 'round';
                    ctx.shadowBlur = 15;
                    ctx.shadowColor = color;
                    
                    // Fade out stroke
                    const gradient = ctx.createLinearGradient(trail[0].x, trail[0].y, trail[trail.length-1].x, trail[trail.length-1].y);
                    gradient.addColorStop(0, `${color}ff`);
                    gradient.addColorStop(1, `${color}00`);
                    
                    ctx.strokeStyle = gradient;
                    ctx.lineWidth = 6;
                    ctx.stroke();
                    ctx.shadowBlur = 0;
                }
            });
        });
    };

    const handleAirDrawing = (ctx: CanvasRenderingContext2D, smoothed: Landmark[][], width: number, height: number) => {
        // Find dominant hand index (defaulting to first hand for drawing)
        const hand = smoothed[0];
        if (!hand) return;

        const indexTip = hand[8];
        const thumbTip = hand[4];
        
        // Calculate distance between thumb and index for pinch detection
        const dx = indexTip.x - thumbTip.x;
        const dy = indexTip.y - thumbTip.y;
        const dist = Math.sqrt(dx*dx + dy*dy);
        
        const isPinching = dist < 0.05; // Pinch threshold
        const px = indexTip.x * width;
        const py = indexTip.y * height;

        // Draw brush cursor
        ctx.beginPath();
        ctx.arc(px, py, isPinching ? stateRef.current.brushSize : stateRef.current.brushSize + 5, 0, 2*Math.PI);
        ctx.fillStyle = isPinching ? stateRef.current.brushColor : 'rgba(255,255,255,0.3)';
        ctx.fill();
        if (!isPinching) {
            ctx.strokeStyle = stateRef.current.brushColor;
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        if (isPinching) {
            stateRef.current.currentPath.push({ x: px, y: py });
        } else {
            // Pinch released, save path
            if (stateRef.current.currentPath.length > 0) {
                stateRef.current.drawingPaths.push({
                    points: [...stateRef.current.currentPath],
                    color: stateRef.current.brushColor,
                    size: stateRef.current.brushSize
                });
                stateRef.current.currentPath = [];
            }
        }
    };

    const drawClaws = (ctx: CanvasRenderingContext2D, smoothed: Landmark[][], width: number, height: number, state: any) => {
        smoothed.forEach((hand, handIdx) => {
            // Fist detection
            const wrist = hand[0];
            let curledCount = 0;
            const tips = [8, 12, 16, 20];
            const pips = [6, 10, 14, 18];
            
            for (let i = 0; i < 4; i++) {
                const tipDist = Math.hypot(hand[tips[i]].x - wrist.x, hand[tips[i]].y - wrist.y);
                const pipDist = Math.hypot(hand[pips[i]].x - wrist.x, hand[pips[i]].y - wrist.y);
                if (tipDist < pipDist) {
                    curledCount++;
                }
            }
            
            const isFist = curledCount >= 3;
            
            // Animation logic
            if (state.clawExtension === undefined) {
                state.clawExtension = [0, 0];
            }
            const targetExtension = isFist ? 1 : 0;
            state.clawExtension[handIdx] += (targetExtension - state.clawExtension[handIdx]) * 0.15; // Smooth animation
            
            const extension = state.clawExtension[handIdx];

            if (extension > 0.01) { 
                const knuckles = [5, 9, 13]; // Index, Middle, Ring knuckles
                const middleKnuckle = hand[9];

                // Calculate direction vector from wrist to middle knuckle
                const dx = middleKnuckle.x - wrist.x;
                const dy = middleKnuckle.y - wrist.y;
                const dist = Math.sqrt(dx*dx + dy*dy);
                
                // Normalize direction vector
                const dirX = dx / dist;
                const dirY = dy / dist;

                // Claw length, animated
                const clawLength = dist * 3.0 * width * extension; 

                knuckles.forEach((knuckleIdx) => {
                    const startX = hand[knuckleIdx].x * width;
                    const startY = hand[knuckleIdx].y * height;
                    
                    // We use the parallel direction vector for all claws to prevent twisting
                    const endX = startX + dirX * clawLength;
                    const endY = startY + dirY * clawLength * (width / height); // Aspect ratio fix

                    // Draw the metallic claw
                    ctx.beginPath();
                    ctx.moveTo(startX, startY);
                    
                    const perpX = -dirY * 4 * extension; // Width of claw base, scales with extension
                    const perpY = dirX * 4 * extension;

                    ctx.lineTo(startX + perpX, startY + perpY);
                    ctx.lineTo(endX, endY);
                    ctx.lineTo(startX - perpX, startY - perpY);
                    ctx.closePath();

                    // Metallic gradient
                    const grad = ctx.createLinearGradient(startX, startY, endX, endY);
                    grad.addColorStop(0, '#555555');
                    grad.addColorStop(0.2, '#ffffff');
                    grad.addColorStop(0.8, '#dddddd');
                    grad.addColorStop(1, '#888888');

                    ctx.fillStyle = grad;
                    ctx.fill();
                    
                    ctx.strokeStyle = '#333333';
                    ctx.lineWidth = 1;
                    ctx.stroke();

                    // Add a subtle glow
                    ctx.shadowBlur = 15;
                    ctx.shadowColor = 'rgba(200, 230, 255, 0.6)';
                    ctx.stroke();
                    ctx.shadowBlur = 0;
                });
            }
        });
    };

    const drawSpidermanWeb = (ctx: CanvasRenderingContext2D, smoothed: Landmark[][], width: number, height: number, state: any) => {
        if (!state.spidermanState) {
            state.spidermanState = {
                wasGesture: [false, false],
                webs: [null, null] // one web per hand
            };
        }

        smoothed.forEach((hand, handIdx) => {
            const wrist = hand[0];
            const tips = [8, 12, 16, 20];
            const pips = [6, 10, 14, 18];
            
            const isCurled = (idx: number) => {
                const tipDist = Math.hypot(hand[tips[idx]].x - wrist.x, hand[tips[idx]].y - wrist.y);
                const pipDist = Math.hypot(hand[pips[idx]].x - wrist.x, hand[pips[idx]].y - wrist.y);
                return tipDist < pipDist;
            };
            
            const indexCurled = isCurled(0);
            const middleCurled = isCurled(1);
            const ringCurled = isCurled(2);
            const pinkyCurled = isCurled(3);

            // Spiderman gesture: middle & ring curled, index & pinky & thumb extended
            const isSpiderman = !indexCurled && middleCurled && ringCurled && !pinkyCurled;
            const wasSpiderman = state.spidermanState.wasGesture[handIdx];

            if (isSpiderman && !wasSpiderman) {
                // Shoot a new web
                const middleKnuckle = hand[9];
                const dx = middleKnuckle.x - wrist.x;
                const dy = middleKnuckle.y - wrist.y;
                const dist = Math.sqrt(dx*dx + dy*dy);
                
                state.spidermanState.webs[handIdx] = {
                    dirX: dx / dist,
                    dirY: dy / dist,
                    progress: 0,
                    startX: wrist.x * width,
                    startY: wrist.y * height,
                    active: true
                };
            } else if (!isSpiderman && state.spidermanState.webs[handIdx]) {
                // Stop active web
                state.spidermanState.webs[handIdx].active = false;
            }

            state.spidermanState.wasGesture[handIdx] = isSpiderman;

            const web = state.spidermanState.webs[handIdx];
            if (web) {
                // Animate progress
                if (web.active && web.progress < 1) {
                    web.progress += 0.08; // shoot speed
                    if (web.progress > 1) web.progress = 1;
                } else if (!web.active && web.progress > 0) {
                    web.progress -= 0.15; // retract speed
                    if (web.progress <= 0) {
                        state.spidermanState.webs[handIdx] = null;
                        return;
                    }
                }

                // Update start position dynamically if still shooting
                if (web.active) {
                    const middleKnuckle = hand[9];
                    const dx = middleKnuckle.x - wrist.x;
                    const dy = middleKnuckle.y - wrist.y;
                    const dist = Math.sqrt(dx*dx + dy*dy);
                    web.dirX = dx / dist;
                    web.dirY = dy / dist;
                    web.startX = wrist.x * width;
                    web.startY = wrist.y * height;
                }

                const currentX = web.startX + web.dirX * 2500 * web.progress;
                const currentY = web.startY + web.dirY * 2500 * web.progress * (width/height);

                // Draw the main web line
                ctx.beginPath();
                ctx.moveTo(web.startX, web.startY);
                ctx.lineTo(currentX, currentY);
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 4;
                ctx.lineCap = 'round';
                ctx.stroke();

                // Draw surrounding thin strands
                for (let j = -3; j <= 3; j++) {
                    if (j === 0) continue;
                    ctx.beginPath();
                    ctx.moveTo(web.startX, web.startY);
                    
                    const spreadAngle = j * 0.04;
                    const cos = Math.cos(spreadAngle);
                    const sin = Math.sin(spreadAngle);
                    const strandDirX = web.dirX * cos - web.dirY * sin;
                    const strandDirY = web.dirX * sin + web.dirY * cos;
                    
                    const strandTargetX = web.startX + strandDirX * 2500 * web.progress;
                    const strandTargetY = web.startY + strandDirY * 2500 * web.progress * (width/height);
                    
                    ctx.lineTo(strandTargetX, strandTargetY);
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.6)';
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                }

                // Draw web cross-links
                for (let d = 80; d < 2500 * web.progress; d += 90) {
                    ctx.beginPath();
                    for (let s = -3; s <= 3; s++) {
                        const spreadAngle = s * 0.04;
                        const cos = Math.cos(spreadAngle);
                        const sin = Math.sin(spreadAngle);
                        const strandDirX = web.dirX * cos - web.dirY * sin;
                        const strandDirY = web.dirX * sin + web.dirY * cos;
                        const px = web.startX + strandDirX * d;
                        const py = web.startY + strandDirY * d * (width/height);
                        if (s === -3) ctx.moveTo(px, py);
                        else ctx.lineTo(px, py);
                    }
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
                    ctx.lineWidth = 1;
                    ctx.stroke();
                }
            }
        });
    };

    const renderDrawingPaths = (ctx: CanvasRenderingContext2D) => {
        const drawPath = (points: Point[], color: string, size: number) => {
            if (points.length < 2) return;
            ctx.beginPath();
            ctx.moveTo(points[0].x, points[0].y);
            for (let i = 1; i < points.length; i++) {
                ctx.lineTo(points[i].x, points[i].y);
            }
            ctx.strokeStyle = color;
            ctx.lineWidth = size;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.shadowBlur = 10;
            ctx.shadowColor = color;
            ctx.stroke();
            ctx.shadowBlur = 0;
        };

        stateRef.current.drawingPaths.forEach(path => drawPath(path.points, path.color, path.size));
        drawPath(stateRef.current.currentPath, stateRef.current.brushColor, stateRef.current.brushSize);
    };


    // --- Actions ---

    const toggleFullscreen = () => {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen();
            setIsFullscreen(true);
        } else {
            if (document.exitFullscreen) document.exitFullscreen();
            setIsFullscreen(false);
        }
    };

    const takeScreenshot = () => {
        if (!canvasRef.current) return;
        const dataUrl = canvasRef.current.toDataURL('image/png');
        const link = document.createElement('a');
        link.download = `hand-tracking-${Date.now()}.png`;
        link.href = dataUrl;
        link.click();
    };

    const toggleRecording = () => {
        if (!canvasRef.current) return;
        
        if (isRecording && mediaRecorderRef.current) {
            mediaRecorderRef.current.stop();
            setIsRecording(false);
        } else {
            const stream = canvasRef.current.captureStream(60);
            recordedChunksRef.current = [];
            
            let options = { mimeType: 'video/webm;codecs=vp9' };
            if (!MediaRecorder.isTypeSupported(options.mimeType)) {
                options = { mimeType: 'video/webm' };
            }
            
            try {
                const recorder = new MediaRecorder(stream, options);
                recorder.ondataavailable = (e) => {
                    if (e.data.size > 0) recordedChunksRef.current.push(e.data);
                };
                recorder.onstop = () => {
                    const blob = new Blob(recordedChunksRef.current, { type: 'video/webm' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.download = `recording-${Date.now()}.webm`;
                    link.href = url;
                    link.click();
                    URL.revokeObjectURL(url);
                };
                recorder.start();
                mediaRecorderRef.current = recorder;
                setIsRecording(true);
            } catch (e) {
                console.error("Recording failed", e);
                alert("Recording is not supported in this browser.");
            }
        }
    };


    // --- Loading UI ---
    if (!isLoaded) {
        return (
            <div className="flex flex-col items-center justify-center h-screen w-screen bg-slate-950 text-emerald-400 font-sans">
                <Activity className="w-16 h-16 animate-pulse mb-6" />
                <h1 className="text-2xl font-bold tracking-widest uppercase mb-2">Initializing Tracking Engine</h1>
                <p className="text-slate-400 text-sm">Loading Neural Networks...</p>
            </div>
        );
    }

    return (
        <div className="relative w-screen h-screen bg-black overflow-hidden font-sans select-none">
            
            {/* Background Video (Hidden, processed into canvas) */}
            <video 
                ref={videoRef} 
                className="hidden" 
                playsInline 
            />

            {/* Main Render Canvas */}
            <canvas 
                ref={canvasRef} 
                className="absolute inset-0 w-full h-full object-cover"
            />

            {/* --- Top HUD --- */}
            <div className="absolute top-0 left-0 w-full p-6 flex justify-between items-start pointer-events-none">
                <div className="flex flex-col gap-2">
                    <div className="bg-black/50 backdrop-blur-md border border-white/10 px-4 py-2 rounded-full flex items-center gap-3">
                        <Activity className="w-4 h-4 text-emerald-400" />
                        <span className="text-emerald-400 font-mono text-sm">{fps} FPS</span>
                    </div>
                    <div className="bg-black/50 backdrop-blur-md border border-white/10 px-4 py-2 rounded-full flex items-center gap-3">
                        <MousePointer2 className="w-4 h-4 text-blue-400" />
                        <span className="text-blue-400 font-mono text-sm">{handsDetected} Hands Tracked</span>
                    </div>
                </div>

                <div className="flex gap-3 pointer-events-auto">
                    <button onClick={takeScreenshot} className="p-3 bg-black/50 backdrop-blur-md border border-white/10 rounded-full text-white hover:bg-white/20 transition-all" title="Screenshot">
                        <Camera className="w-5 h-5" />
                    </button>
                    <button onClick={toggleRecording} className={`p-3 backdrop-blur-md border rounded-full transition-all ${isRecording ? 'bg-red-500/80 border-red-400 text-white animate-pulse' : 'bg-black/50 border-white/10 text-white hover:bg-white/20'}`} title="Record WebM">
                        <Video className="w-5 h-5" />
                    </button>
                    <button onClick={toggleFullscreen} className="p-3 bg-black/50 backdrop-blur-md border border-white/10 rounded-full text-white hover:bg-white/20 transition-all">
                        <MonitorPlay className="w-5 h-5" />
                    </button>
                </div>
            </div>

            {/* --- Left Control Panel --- */}
            <div className="absolute left-6 top-1/2 -translate-y-1/2 flex flex-col gap-4 pointer-events-auto">
                <div className="bg-black/60 backdrop-blur-xl border border-white/10 p-5 rounded-3xl shadow-2xl flex flex-col gap-6 w-72">
                    
                    <div>
                        <h2 className="text-white text-lg font-semibold tracking-wide flex items-center gap-2 mb-4">
                            <Settings className="w-5 h-5 text-indigo-400" />
                            Engine Controls
                        </h2>
                        
                        <div className="mb-4">
                            <label className="text-xs text-slate-400 uppercase tracking-wider mb-2 block">Camera Source</label>
                            <select 
                                className="w-full bg-white/5 border border-white/10 text-white text-sm rounded-lg p-2 outline-none focus:border-indigo-400"
                                value={selectedCamera}
                                onChange={(e) => setSelectedCamera(e.target.value)}
                            >
                                {cameras.map(cam => (
                                    <option key={cam.deviceId} value={cam.deviceId}>{cam.label || `Camera ${cam.deviceId.slice(0,5)}`}</option>
                                ))}
                            </select>
                        </div>
                    </div>

                    <div className="h-px bg-white/10 w-full" />

                    <div className="flex flex-col gap-3">
                        <label className="text-xs text-slate-400 uppercase tracking-wider mb-1 block">Active Modules</label>
                        
                        <button 
                            onClick={() => setUiState(s => ({ ...s, showStrings: !s.showStrings }))}
                            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${uiState.showStrings ? 'bg-indigo-500/20 border-indigo-500/50 text-white' : 'bg-white/5 border-transparent text-slate-400 hover:bg-white/10'}`}
                        >
                            <Wand2 className={`w-5 h-5 ${uiState.showStrings ? 'text-indigo-400' : ''}`} />
                            <div className="flex flex-col items-start text-sm">
                                <span className="font-medium">Dynamic Strings</span>
                                <span className="text-xs opacity-60">Connect fingertips</span>
                            </div>
                        </button>

                        <button 
                            onClick={() => setUiState(s => ({ ...s, showTrails: !s.showTrails }))}
                            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${uiState.showTrails ? 'bg-emerald-500/20 border-emerald-500/50 text-white' : 'bg-white/5 border-transparent text-slate-400 hover:bg-white/10'}`}
                        >
                            <Activity className={`w-5 h-5 ${uiState.showTrails ? 'text-emerald-400' : ''}`} />
                            <div className="flex flex-col items-start text-sm">
                                <span className="font-medium">Finger Trails</span>
                                <span className="text-xs opacity-60">Motion history paths</span>
                            </div>
                        </button>

                        <button 
                            onClick={() => setUiState(s => ({ ...s, showDrawing: !s.showDrawing }))}
                            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${uiState.showDrawing ? 'bg-pink-500/20 border-pink-500/50 text-white' : 'bg-white/5 border-transparent text-slate-400 hover:bg-white/10'}`}
                        >
                            <Palette className={`w-5 h-5 ${uiState.showDrawing ? 'text-pink-400' : ''}`} />
                            <div className="flex flex-col items-start text-sm">
                                <span className="font-medium">Air Drawing</span>
                                <span className="text-xs opacity-60">Pinch index & thumb</span>
                            </div>
                        </button>

                        <button 
                            onClick={() => setUiState(s => ({ ...s, showClaws: !s.showClaws }))}
                            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${uiState.showClaws ? 'bg-amber-500/20 border-amber-500/50 text-white' : 'bg-white/5 border-transparent text-slate-400 hover:bg-white/10'}`}
                        >
                            <Swords className={`w-5 h-5 ${uiState.showClaws ? 'text-amber-400' : ''}`} />
                            <div className="flex flex-col items-start text-sm">
                                <span className="font-medium">X-Men Claws</span>
                                <span className="text-xs opacity-60">Fist activates</span>
                            </div>
                        </button>

                        <button 
                            onClick={() => setUiState(s => ({ ...s, showSpiderman: !s.showSpiderman }))}
                            className={`flex items-center gap-3 p-3 rounded-xl border transition-all ${uiState.showSpiderman ? 'bg-red-500/20 border-red-500/50 text-white' : 'bg-white/5 border-transparent text-slate-400 hover:bg-white/10'}`}
                        >
                            <Crosshair className={`w-5 h-5 ${uiState.showSpiderman ? 'text-red-400' : ''}`} />
                            <div className="flex flex-col items-start text-sm">
                                <span className="font-medium">Spiderman Web</span>
                                <span className="text-xs opacity-60">Web shooter gesture</span>
                            </div>
                        </button>
                    </div>

                    <div className="h-px bg-white/10 w-full" />

                    <label className="flex items-center gap-3 cursor-pointer text-sm text-slate-300 hover:text-white transition-colors">
                        <input 
                            type="checkbox" 
                            className="accent-indigo-500 w-4 h-4 cursor-pointer"
                            checked={uiState.showLandmarks}
                            onChange={(e) => setUiState(s => ({ ...s, showLandmarks: e.target.checked }))}
                        />
                        Render Joint Landmarks
                    </label>

                </div>
            </div>

            {/* --- Drawing Tools (Appears only when Drawing Mode is active) --- */}
            {uiState.showDrawing && (
                <div className="absolute bottom-8 left-1/2 -translate-x-1/2 bg-black/60 backdrop-blur-xl border border-white/10 p-4 rounded-2xl shadow-2xl flex items-center gap-6 pointer-events-auto animate-in slide-in-from-bottom-8 fade-in duration-300">
                    <div className="flex items-center gap-3">
                        <span className="text-xs text-slate-400 uppercase tracking-widest">Color</span>
                        {COLORS.map(color => (
                            <button 
                                key={color}
                                onClick={() => setUiState(s => ({ ...s, brushColor: color }))}
                                className={`w-8 h-8 rounded-full border-2 transition-all ${uiState.brushColor === color ? 'border-white scale-110 shadow-[0_0_15px_rgba(255,255,255,0.5)]' : 'border-transparent opacity-60 hover:opacity-100'}`}
                                style={{ backgroundColor: color }}
                            />
                        ))}
                    </div>
                    
                    <div className="w-px h-8 bg-white/20" />
                    
                    <div className="flex items-center gap-4">
                        <span className="text-xs text-slate-400 uppercase tracking-widest">Size</span>
                        <input 
                            type="range" 
                            min="2" max="20" 
                            value={uiState.brushSize}
                            onChange={(e) => setUiState(s => ({ ...s, brushSize: Number(e.target.value) }))}
                            className="w-24 accent-pink-500"
                        />
                    </div>

                    <div className="w-px h-8 bg-white/20" />

                    <div className="flex items-center gap-2">
                        <button 
                            onClick={() => {
                                stateRef.current.drawingPaths.pop();
                            }}
                            className="p-2 text-slate-300 hover:text-white hover:bg-white/10 rounded-lg transition-colors"
                            title="Undo Last Stroke"
                        >
                            <Undo2 className="w-5 h-5" />
                        </button>
                        <button 
                            onClick={() => {
                                stateRef.current.drawingPaths = [];
                                stateRef.current.currentPath = [];
                            }}
                            className="p-2 text-red-400 hover:text-red-300 hover:bg-red-400/10 rounded-lg transition-colors"
                            title="Clear Canvas"
                        >
                            <Trash2 className="w-5 h-5" />
                        </button>
                    </div>
                </div>
            )}

        </div>
    );
}